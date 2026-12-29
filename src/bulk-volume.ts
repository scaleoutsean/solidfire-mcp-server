import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { checkS3Prefix, runSuffixPattern, validRunSuffix } from "./bulk-backup-s3.js";
import type { BackupTarget, CheckPrefix, PrefixState } from "./bulk-backup-s3.js";
import { BackupState, BackupStateBusy, backupFormat, positiveID } from "./bulk-backup-state.js";
import type { BackupRecord, TerminalStatus } from "./bulk-backup-state.js";
import type { SolidFireClient } from "./solidfire-client.js";

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const profileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/);
const endpointSchema = z.string().refine((value) => {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.pathname === "/" && !url.username &&
    !url.password && !url.search && !url.hash && /^https:\/\/[^/?#]+\/?$/.test(value);
});
const configSchema = z.strictObject({
  clusterConcurrencyLimit: positiveID.optional(),
  free_slots_per_node: positiveID.default(1),
  profiles: z.record(profileName, z.strictObject({
    endpoint: endpointSchema,
    bucket: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
    region: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    format: backupFormat,
    accessKeyIdEnv: envName,
    secretAccessKeyEnv: envName,
  })),
});
const clusterSchema = z.object({ clusterInfo: z.object({ name: z.string(), uniqueID: z.string().min(1) }) });
const volumeSchema = z.object({ volumes: z.array(z.object({ volumeID: positiveID, name: z.string(), totalSize: positiveID })) });
const statsSchema = z.object({ volumeStats: z.array(z.object({
  volumeID: positiveID, nonZeroBlocks: z.number().int().nonnegative().nullish(),
})) });
const reportSchema = z.object({
  services: z.array(z.object({ serviceID: positiveID, nodeID: positiveID })),
  slices: z.array(z.object({ volumeID: z.number().int().nonnegative(), primary: z.number().int().nonnegative() })),
});
const limitsSchema = z.object({
  bulkVolumeJobsPerNodeMax: positiveID,
  bulkVolumeJobsPerVolumeMax: positiveID,
  bulkVolumeJobsPerClusterMax: positiveID.optional(),
});
const jobSchema = z.object({
  type: z.enum(["read", "write"]),
  status: z.enum(["preparing", "running", "complete", "failed"]),
  key: z.string().min(1),
  srcVolumeID: z.number().int().nonnegative(),
  dstVolumeID: positiveID.nullish(),
  bulkVolumeID: positiveID.optional(),
  percentComplete: z.number().min(0).max(100).optional().catch(undefined),
  remainingTime: z.number().int().nonnegative().optional().catch(undefined),
});
const jobListSchema = z.object({ bulkVolumeJobs: z.array(jobSchema) });
const asyncSchema = z.object({
  status: z.enum(["running", "complete"]),
  resultType: z.string().optional(),
  createTime: z.iso.datetime().optional().catch(undefined),
  error: z.unknown().optional(),
  result: z.unknown().optional(),
});
const asyncDetails = z.object({
  volumeID: positiveID.optional(), bvID: positiveID.optional(), message: z.string().optional().catch(undefined),
});
const startedSchema = z.object({ asyncHandle: positiveID, key: z.string().min(1) });
const eventsSchema = z.object({ events: z.array(z.unknown()) });
const successEventSchema = z.object({
  eventInfoType: z.literal("bulkOpEvent"),
  details: z.object({
    type: z.literal("read"), result: z.literal("succeeded"),
    bvID: positiveID, volumeID: positiveID, message: z.string(),
  }),
});
type BackupConfig = z.infer<typeof configSchema>;
type BulkJob = z.infer<typeof jobSchema>;
type Assessment = Exclude<PrefixState, "empty">;
type Approval = (destination: string, state: Assessment, suggestion?: string) => Promise<
  { action: "reuse" | "suggested" } | { action: "modify"; suffix: string } | undefined
>;

class BackupRefusal extends Error {}

function refuse(message: string): never {
  throw new BackupRefusal(message);
}

function response(result: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
    ...(isError ? { isError } : {}),
  };
}

async function configuration(path: string): Promise<BackupConfig> {
  if (!isAbsolute(path)) refuse("SF_BACKUP_CONFIG must be an absolute path.");
  try {
    return configSchema.parse(JSON.parse(await readFile(path, "utf8")));
  } catch {
    return refuse("Invalid backup configuration. Check the local profile and concurrency settings.");
  }
}

function safeName(name: string) {
  if (!name || /[/\\\p{Cc}\p{Cf}]/u.test(name)) refuse("Element returned a name that is unsafe in a backup prefix.");
  return name;
}

function prefixFor(base: string, suffix?: string) {
  if (suffix === undefined) return base;
  if (!validRunSuffix(suffix)) refuse("Use a suffix of 1–64 ASCII letters, digits, or hyphens, excluding reserved layout names.");
  return `${base}/${suffix}/`;
}

function keyForPrefix(prefix: string): string {
  return prefix.replace(/\/$/, "");
}

function prefixesOverlap(a: string, b: string): boolean {
  a = keyForPrefix(a);
  b = keyForPrefix(b);
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function jobVolume(job: BulkJob): number {
  return job.type === "write" ? (job.dstVolumeID ?? job.srcVolumeID) : job.srcVolumeID;
}

function manifestKeyFrom(message: string | undefined, prefix: string): string | undefined {
  const key = message?.match(/(?:^|\s)Backup manifest is (.+?\/SFManifest\.\d{4}-\d{2}-\d{2}T\d{2}\.\d{2}\.\d{2}Z)\.(?:\s|$)/)?.[1];
  const root = `${keyForPrefix(prefix)}/`;
  if (!key?.startsWith(root) || key.slice(root.length).includes("/")) return;
  return key;
}

async function jobStatus(client: SolidFireClient, record: BackupRecord): Promise<{
  status: TerminalStatus | "running" | "unknown";
  bulkVolumeID?: number | undefined;
  manifestKey?: string | undefined;
  createTime?: string | undefined;
}> {
  try {
    const result = asyncSchema.parse(await client.callBulkBackup("GetAsyncResult", {
      asyncHandle: record.handle, keepResult: true,
    }));
    if (result.resultType !== undefined && result.resultType !== "BulkVolume") return { status: "unknown" };
    if (result.status === "running" && result.error == null) return { status: "running" };
    if (result.status !== "complete" || result.resultType !== "BulkVolume") return { status: "unknown" };
    const failed = result.error != null;
    if (failed === (result.result != null)) return { status: "unknown" };
    const parsed = asyncDetails.safeParse(failed ? result.error : result.result);
    if (!parsed.success || (parsed.data.volumeID !== undefined && parsed.data.volumeID !== record.volumeID) ||
      (!failed && parsed.data.volumeID === undefined)) return { status: "unknown" };
    return { status: failed ? "failed" : "succeeded", bulkVolumeID: parsed.data.bvID, createTime: result.createTime,
      manifestKey: failed ? undefined : manifestKeyFrom(parsed.data.message, record.prefix) };
  } catch {
    return { status: "unknown" };
  }
}

async function manifestFromEvents(client: SolidFireClient, record: BackupRecord, bulkVolumeID: number, createTime: string) {
  try {
    const { events } = eventsSchema.parse(await client.callBulkBackup("ListEvents", {
      eventType: "bulkOpEvent", startReportTime: createTime, maxEvents: 100,
    }));
    const matches = new Set<string>();
    for (const event of events) {
      const parsed = successEventSchema.safeParse(event);
      if (!parsed.success) continue;
      const { bvID, volumeID, message } = parsed.data.details;
      if (bvID !== bulkVolumeID || volumeID !== record.volumeID) continue;
      const key = manifestKeyFrom(message, record.prefix);
      if (key) matches.add(key);
    }
    return matches.size === 1 ? matches.values().next().value : undefined;
  } catch {
    return undefined;
  }
}

async function listJobs(client: SolidFireClient): Promise<BulkJob[]> {
  return jobListSchema.parse(await client.callBulkBackup("ListBulkVolumeJobs")).bulkVolumeJobs;
}

async function admit(
  client: SolidFireClient,
  config: BackupConfig,
  records: BackupRecord[],
  clusterID: string,
  volumeID: number,
) {
  const [rawReport, rawLimits, jobs] = await Promise.all([
    client.callBulkBackup("GetReport", { reportName: "slices.json" }),
    client.call("GetLimits"),
    listJobs(client),
  ]);
  const { services, slices } = reportSchema.parse(rawReport);
  const limits = limitsSchema.parse(rawLimits);
  const clusterLimits = [limits.bulkVolumeJobsPerClusterMax, config.clusterConcurrencyLimit]
    .filter((value): value is number => value !== undefined);
  if (!clusterLimits.length) refuse("Set clusterConcurrencyLimit: Element did not report a cluster-wide bulk-job ceiling.");
  const clusterCap = Math.min(...clusterLimits);
  const nodeCap = limits.bulkVolumeJobsPerNodeMax - config.free_slots_per_node;
  if (nodeCap < 1) refuse("free_slots_per_node must be between 1 and the reported node maximum minus one.");
  const byService = new Map<number, number>();
  const byVolume = new Map<number, number>();
  for (const { serviceID, nodeID } of services) {
    if (byService.has(serviceID)) refuse("Element returned duplicate slice service IDs.");
    byService.set(serviceID, nodeID);
  }
  for (const slice of slices) {
    if (byVolume.has(slice.volumeID)) refuse("Element returned duplicate volume placement entries.");
    byVolume.set(slice.volumeID, byService.get(slice.primary) ?? 0);
  }
  function primary(id: number) {
    return byVolume.get(id) || refuse("Element could not place a relevant volume on a primary node.");
  }
  const nodeID = primary(volumeID);
  let clusterJobs = 0, nodeJobs = 0, volumeJobs = 0;
  const listedKeys = new Map<string, BulkJob>();
  const local = records.filter((record) => record.clusterID === clusterID && !record.terminal);
  const localByKey = new Map(local.flatMap((record) => record.key ? [[record.key, record] as const] : []));
  for (const job of jobs) {
    if (job.status === "complete" || job.status === "failed") continue;
    if (listedKeys.has(job.key)) refuse("Element returned duplicate active bulk jobs.");
    listedKeys.set(job.key, job);
    const id = jobVolume(job);
    const record = localByKey.get(job.key);
    if (record && (id !== record.volumeID || job.type !== "read")) refuse("Element reported conflicting bulk job identity.");
    if (primary(id) === nodeID || record?.nodeID === nodeID) nodeJobs++;
    if (id === volumeID) volumeJobs++;
    clusterJobs++;
  }
  for (const record of local) {
    if (record.key && listedKeys.has(record.key)) continue;
    if (record.handle !== undefined) {
      const { status } = await jobStatus(client, record);
      if (status === "succeeded" || status === "failed") {
        record.terminal = status;
        continue;
      }
    }
    if (primary(record.volumeID) === nodeID || record.nodeID === nodeID) nodeJobs++;
    if (record.volumeID === volumeID) volumeJobs++;
    clusterJobs++;
  }
  return {
    nodeID,
    busy: clusterJobs >= clusterCap || nodeJobs >= nodeCap || volumeJobs >= limits.bulkVolumeJobsPerVolumeMax,
    active: { cluster: clusterJobs, node: nodeJobs, volume: volumeJobs },
    limits: { cluster: clusterCap, node: nodeCap, volume: limits.bulkVolumeJobsPerVolumeMax },
  };
}

function publicRecord(record: BackupRecord) {
  return {
    volumeID: record.volumeID, sizeBytes: record.sizeBytes, format: record.format,
    bucket: record.bucket, prefix: record.prefix, asyncHandle: record.handle,
  };
}

function requestApproval(server: McpServer, signal: AbortSignal): Approval {
  return async (destination, state, suggestion) => {
    const capability = server.server.getClientCapabilities()?.elicitation;
    if (!capability || (!capability.form && capability.url)) return;
    try {
      const reply = await server.server.elicitInput({
        mode: "form",
        message: `${destination} is ${state}. Reusing a prefix may retain older generations and consume additional quota. No backup starts unless you approve.`,
        requestedSchema: {
          type: "object",
          required: ["decision"],
          properties: {
            decision: {
              type: "string", title: "Backup destination decision",
              oneOf: [
                { const: "cancel", title: "Cancel backup" },
                { const: "reuse", title: "Approve this exact destination" },
                ...(suggestion ? [
                  { const: "suggested", title: `Try suffix ${suggestion}` },
                  { const: "modify", title: "Enter a different suffix" },
                ] : []),
              ],
              default: "cancel",
            },
            ...(suggestion ? {
              suffix: { type: "string" as const, title: "New suffix (for Enter a different suffix)", maxLength: 64 },
            } : {}),
          },
        },
      }, { signal, timeout: 60_000 });
      if (reply.action !== "accept") return;
      const { decision, suffix } = reply.content ?? {};
      if (decision === "reuse") return { action: "reuse" };
      if (suggestion && decision === "suggested") return { action: "suggested" };
      if (suggestion && decision === "modify" && typeof suffix === "string") return { action: "modify", suffix };
    } catch {
      return;
    }
  };
}

export function registerBulkBackupTools(
  server: McpServer,
  environment: NodeJS.ProcessEnv,
  clientFactory: () => SolidFireClient,
  checkPrefix: CheckPrefix = checkS3Prefix,
): void {
  const configPath = environment.SF_BACKUP_CONFIG;
  if (!configPath) return;
  const state = new BackupState(`${configPath}.state`);
  server.registerTool("start_backup", {
    title: "Start SolidFire backup to S3",
    description: "Start one whole-volume backup to a configured profile. Returns a handle; use backup_status to check it. Never guess a profile or retry an unknown submission.",
    inputSchema: z.strictObject({
      volumeID: positiveID, profile: profileName, suffix: z.string().regex(runSuffixPattern).optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ volumeID, profile, suffix }, { signal }) => {
    try {
      const config = await configuration(configPath);
      const chosen = Object.hasOwn(config.profiles, profile) ? config.profiles[profile] : undefined;
      if (!chosen) refuse("Unknown backup profile. Use an operator-configured profile name.");
      const accessKeyId = environment[chosen.accessKeyIdEnv];
      const secretAccessKey = environment[chosen.secretAccessKeyEnv];
      if (!accessKeyId?.trim() || !secretAccessKey?.trim()) refuse("The backup profile credentials are not available in the environment.");
      const target: BackupTarget = { ...chosen, endpoint: new URL(chosen.endpoint).origin, accessKeyId, secretAccessKey };
      const client = clientFactory();
      if (!client.verifiesTls) refuse("Bulk backup requires verified cluster TLS.");
      if (suffix !== undefined && !validRunSuffix(suffix)) refuse("The requested suffix is reserved or invalid.");
      const [cluster, volumes, stats] = await Promise.all([
        client.call("GetClusterInfo").then((result) => clusterSchema.parse(result).clusterInfo),
        client.call("ListVolumes", { volumeIDs: [volumeID] }).then((result) => volumeSchema.parse(result).volumes),
        client.call("ListVolumeStats", { volumeIDs: [volumeID] })
          .then((result) => statsSchema.parse(result).volumeStats).catch(() => []),
      ]);
      const volume = volumes.find((entry) => entry.volumeID === volumeID);
      if (!volume || volume.totalSize % 4096 !== 0) refuse("The requested volume is missing or is not aligned to 4 KiB blocks.");
      const base = `${safeName(cluster.name)}-${safeName(cluster.uniqueID)}/${safeName(volume.name)}-${volumeID}`;
      let prefix = prefixFor(base, suffix);
      let assessment = await checkPrefix(target, prefix, suffix !== undefined, signal);
      const approve = requestApproval(server, signal);
      const description = () => `Volume ${volumeID} (${chosen.format}) → ${target.endpoint}/${target.bucket}/${prefix}`;
      if (assessment !== "empty") {
        const suggestion = String(Math.floor(Date.now() / 1000));
        const approval = await approve(description(), assessment, suggestion);
        if (!approval) return response({ status: "not_started", prefixState: assessment, bucket: target.bucket, prefix, suggestedSuffix: suggestion });
        if (approval.action !== "reuse") {
          suffix = approval.action === "modify" ? approval.suffix : suggestion;
          prefix = prefixFor(base, suffix);
          assessment = await checkPrefix(target, prefix, true, signal);
          if (assessment !== "empty" && (await approve(description(), assessment))?.action !== "reuse") {
            return response({ status: "not_started", prefixState: assessment, bucket: target.bucket, prefix });
          }
        }
      }
      if (signal.aborted) return response({ status: "not_started" });
      return await state.locked(async (records, save) => {
        const admission = await admit(client, config, records, cluster.uniqueID, volumeID);
        await save();
        if (admission.busy) return response({ status: "busy", active: admission.active, limits: admission.limits });
        if (records.some((record) => !record.terminal && record.bucket === target.bucket &&
          record.endpoint === target.endpoint && prefixesOverlap(record.prefix, prefix))) {
          return response({ status: "busy", reason: "A local submission holds an overlapping destination reservation." });
        }
        const latest = await checkPrefix(target, prefix, suffix !== undefined, signal);
        if ((latest !== "empty" && latest !== assessment) || signal.aborted) {
          return response({ status: "not_started", prefixState: latest, bucket: target.bucket, prefix,
            reason: "The check changed or the request was cancelled. No backup was submitted." });
        }
        const current = volumeSchema.parse(await client.call("ListVolumes", { volumeIDs: [volumeID] }))
          .volumes.find((entry) => entry.volumeID === volumeID);
        if (current?.totalSize !== volume.totalSize || current.name !== volume.name) {
          refuse("The volume changed during preflight. Review the current volume and try again.");
        }
        const blocks = stats.find((entry) => entry.volumeID === volumeID)?.nonZeroBlocks;
        const utilizationNotice = blocks != null && BigInt(blocks) * 4096n * 10n > BigInt(volume.totalSize) * 9n
          ? "Element reports more than 90% non-zero blocks. Check host filesystem usage and whether discard or fstrim is appropriate."
          : undefined;
        const record: BackupRecord = {
          id: randomUUID(), clusterID: cluster.uniqueID, volumeID, nodeID: admission.nodeID,
          sizeBytes: volume.totalSize, format: chosen.format, endpoint: target.endpoint, bucket: target.bucket, prefix,
        };
        records.push(record);
        await save();
        if (signal.aborted) {
          records.pop();
          await save();
          return response({ status: "not_started" });
        }
        try {
          const result = startedSchema.parse(await client.callBulkBackup("StartBulkVolumeRead", {
            volumeID, format: chosen.format, script: "bv_internal.py",
            scriptParameters: {
              range: { lba: 0, blocks: volume.totalSize / 4096 },
              write: {
                awsAccessKeyID: accessKeyId, awsSecretAccessKey: secretAccessKey, endpoint: "s3",
                hostname: new URL(target.endpoint).host, bucket: target.bucket, prefix,
              },
            },
          }));
          record.handle = result.asyncHandle;
          record.key = result.key;
        } catch {
          return response({ status: "unknown", reservationID: record.id, ...publicRecord(record),
            reason: "Element may have accepted the request. Check the cluster before retrying." }, true);
        }
        try {
          await save();
        } catch {
          return response({ status: "submitted", ...publicRecord(record), utilizationNotice,
            warning: "Could not persist the handle. Use Element to monitor or reconcile the local reservation." });
        }
        return response({ status: "submitted", ...publicRecord(record), utilizationNotice });
      });
    } catch (error) {
      if (error instanceof BackupStateBusy) return response({ status: "busy", reason: "Local backup submission lock is held." });
      return response({ status: "not_started", reason: error instanceof BackupRefusal
        ? error.message : "Backup preflight could not verify Element data or local state." }, true);
    }
  });

  server.registerTool("backup_status", {
    title: "Check SolidFire backup status",
    description: "Look up a previously submitted backup without consuming its Element async result.",
    inputSchema: z.strictObject({ asyncHandle: positiveID }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ asyncHandle }) => {
    try {
      if (!isAbsolute(configPath)) refuse("SF_BACKUP_CONFIG must be an absolute path.");
      const client = clientFactory();
      if (!client.verifiesTls) refuse("Bulk backup requires verified cluster TLS.");
      const cluster = clusterSchema.parse(await client.call("GetClusterInfo")).clusterInfo;
      const matches = (await state.read()).filter((entry) => entry.clusterID === cluster.uniqueID && entry.handle === asyncHandle);
      const record = matches.length === 1 ? matches[0] : undefined;
      if (!record) return response({ status: "unknown", asyncHandle, reason: "No matching backup in this cluster's local journal." });
      const job = await jobStatus(client, record);
      const status = job.status === "unknown" ? (record.terminal ?? "unknown") : job.status;
      const progress = status === "running" ? await listJobs(client).then((jobs) =>
        jobs.find((entry) => entry.key === record.key && entry.srcVolumeID === record.volumeID && entry.type === "read"),
      ).catch(() => undefined) : undefined;
      const manifestKey = job.manifestKey ?? (status === "succeeded" && job.bulkVolumeID && job.createTime
        ? await manifestFromEvents(client, record, job.bulkVolumeID, job.createTime) : undefined);
      return response({ status, ...publicRecord(record), bulkVolumeID: job.bulkVolumeID ?? progress?.bulkVolumeID,
        percentComplete: progress?.percentComplete, remainingSeconds: progress?.remainingTime, manifestKey });
    } catch (error) {
      return response({ status: "unknown", asyncHandle, reason: error instanceof BackupRefusal
        ? error.message : "Could not verify this backup against the local journal and Element." }, true);
    }
  });
}
