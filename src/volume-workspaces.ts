import { isDeepStrictEqual } from "node:util";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import type { SolidFireClient } from "./solidfire-client.js";

const positiveID = z.int().positive();
const size = z.int().positive();
const name = z.string().min(1).max(64).refine((value) => value.trim().length > 0);
const volumeSchema = z.object({
  volumeID: positiveID, accountID: positiveID, name: z.string(), totalSize: size, status: z.string(),
});
const volumesSchema = z.object({ volumes: z.array(volumeSchema) });
const snapshotsSchema = z.object({ snapshots: z.array(z.object({
  snapshotID: positiveID, volumeID: positiveID, totalSize: size, status: z.string(),
})) });
const submissionSchema = z.object({ asyncHandle: positiveID, cloneID: positiveID });
const cloneSubmissionSchema = submissionSchema.extend({ volumeID: positiveID });
const asyncSchema = z.object({
  status: z.enum(["running", "complete"]), error: z.unknown().optional(), result: z.unknown().optional(),
});
const accountPairsSchema = z.array(z.tuple([positiveID, positiveID]));
const pageSize = 250;
const recentJobLimit = 1024;
type Volume = z.infer<typeof volumeSchema>;

class Refusal extends Error {}

function response(result: object, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }], isError };
}

function describe(volume: Volume): string {
  return `${JSON.stringify(volume.name)} (volume ${volume.volumeID}, account ${volume.accountID}, ${volume.totalSize} bytes)`;
}

async function approve(server: McpServer, message: string, signal: AbortSignal): Promise<boolean> {
  const capability = server.server.getClientCapabilities()?.elicitation;
  if (!capability || (!capability.form && capability.url) || signal.aborted) return false;
  try {
    const reply = await server.server.elicitInput({
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        required: ["decision"],
        properties: {
          decision: {
            type: "string", title: "Proceed with this operation?",
            oneOf: [{ const: "no", title: "No" }, { const: "yes", title: "Yes" }],
            default: "no",
          },
        },
      },
    }, { signal, timeout: 60_000 });
    return reply.action === "accept" && reply.content?.decision === "yes" && !signal.aborted;
  } catch {
    return false;
  }
}

async function preflight(client: SolidFireClient, volumeID: number, dstVolumeID?: number, snapshotID?: number) {
  const ids = dstVolumeID === undefined ? [volumeID] : [volumeID, dstVolumeID];
  const [{ volumes }, snapshotList] = await Promise.all([
    client.call("ListVolumes", { volumeIDs: ids, volumeStatus: "active" }).then((result) => volumesSchema.parse(result)),
    snapshotID === undefined ? undefined : client.call("ListSnapshots", { volumeID, snapshotID })
      .then((result) => snapshotsSchema.parse(result)),
  ]);
  const activeVolume = (id: number) => {
    const matches = volumes.filter((volume) => volume.volumeID === id && volume.status === "active");
    if (matches.length !== 1) throw new Refusal(`Could not verify active volume ${id}.`);
    return matches[0]!;
  };
  const source = activeVolume(volumeID);
  const destination = dstVolumeID === undefined ? undefined : activeVolume(dstVolumeID);
  const snapshots = snapshotList?.snapshots.filter((entry) => entry.snapshotID === snapshotID && entry.volumeID === volumeID);
  if (snapshotID !== undefined && (snapshots?.length !== 1 || snapshots[0]?.status !== "done")) {
    throw new Refusal(`Snapshot ${snapshotID} is not a completed snapshot of volume ${volumeID}.`);
  }
  const snapshot = snapshots?.[0];
  if (destination && (destination.totalSize !== source.totalSize ||
    (snapshot && snapshot.totalSize !== destination.totalSize))) {
    throw new Refusal("Copy requires identical source and destination sizes, including the source snapshot when specified.");
  }
  return { source, destination, snapshot };
}

export function registerVolumeWorkspaceTools(
  server: McpServer,
  environment: NodeJS.ProcessEnv,
  clientFactory: () => SolidFireClient,
): void {
  server.registerTool("find_volumes", {
    title: "Find SolidFire volumes by account and exact name",
    description: "Return all active exact-name matches in one SolidFire account. Names can repeat; choose an explicit volume ID. Account scoping is not tenant authorization.",
    inputSchema: z.strictObject({ accountID: positiveID, name }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ accountID, name }, { signal }) => {
    const client = clientFactory();
    const matches: Volume[] = [];
    let startVolumeID = 1;
    while (!signal.aborted) {
      const { volumes } = volumesSchema.parse(await client.call("ListVolumes", {
        accounts: [accountID], volumeName: name, volumeStatus: "active", startVolumeID, limit: pageSize,
      }));
      if (signal.aborted) break;
      for (const volume of volumes) {
        if (volume.volumeID < startVolumeID) throw new Error("ListVolumes returned duplicate or out-of-order volume IDs.");
        startVolumeID = volume.volumeID + 1;
        if (volume.accountID === accountID && volume.name === name && volume.status === "active") matches.push(volume);
      }
      if (volumes.length < pageSize) return response({ matches });
      if (!Number.isSafeInteger(startVolumeID)) throw new Error("ListVolumes cursor exceeds the safe numeric range.");
    }
    throw new Error("Volume lookup cancelled.");
  });

  if (environment.SF_VOLUME_WORKSPACES_ENABLED !== "true") return;
  let pairs: z.infer<typeof accountPairsSchema>;
  try {
    pairs = accountPairsSchema.parse(JSON.parse(environment.SF_VOLUME_ACCOUNT_PAIRS ?? "[]"));
  } catch {
    throw new Error("SF_VOLUME_ACCOUNT_PAIRS must be a JSON array of [sourceAccountID, destinationAccountID] integer pairs.");
  }
  const allowedPairs = new Set(pairs.map(([source, destination]) => `${source}:${destination}`));
  const jobs = new Map<number, { operation: "clone" | "copy"; volumeID: number; cloneID: number }>();
  const checkAccounts = (source: number, destination: number) => {
    if (source !== destination && !allowedPairs.has(`${source}:${destination}`)) {
      throw new Refusal("Cross-account transfer is not configured for this source and destination account pair.");
    }
  };
  const writeClient = () => {
    const client = clientFactory();
    if (!client.verifiesTls) throw new Refusal("Volume workspace operations require verified cluster TLS.");
    return client;
  };
  const notApproved = () => response({ status: "not_started", reason: "Explicit approval was not received in an MCP confirmation form." });
  const notStarted = (error: unknown) => response({
    status: "not_started",
    reason: error instanceof Refusal ? error.message : "Preflight could not verify the Element volume or snapshot information.",
  }, true);

  async function submit(
    client: SolidFireClient,
    request: { method: "CloneVolume"; params: { volumeID: number; snapshotID?: number; name: string; newAccountID: number } }
      | { method: "CopyVolume"; params: { volumeID: number; snapshotID?: number; dstVolumeID: number } },
    signal: AbortSignal,
  ) {
    if (signal.aborted) return response({ status: "not_started", reason: "The request was cancelled." });
    try {
      const raw = await client.callVolumeWorkspace(request.method, request.params);
      const result = submissionSchema.parse(raw);
      const job = request.method === "CloneVolume"
        ? { operation: "clone" as const, volumeID: cloneSubmissionSchema.parse(raw).volumeID, cloneID: result.cloneID }
        : { operation: "copy" as const, volumeID: request.params.dstVolumeID, cloneID: result.cloneID };
      jobs.set(result.asyncHandle, job);
      if (jobs.size > recentJobLimit) jobs.delete(jobs.keys().next().value!);
      return response({ status: "submitted", asyncHandle: result.asyncHandle, ...job });
    } catch {
      return response({ status: "submission_unknown", reason: "Element did not return a usable submission result. Inspect the cluster before retrying." }, true);
    }
  }

  server.registerTool("clone_volume", {
    title: "Create a SolidFire volume clone",
    description: "Clone an active volume ID or one of its snapshots. The name is for the new volume only. Cross-account clones require a configured account pair and explicit confirmation. Check volume_job_status before using the clone.",
    inputSchema: z.strictObject({ volumeID: positiveID, snapshotID: positiveID.optional(), name, newAccountID: positiveID.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, async ({ volumeID, snapshotID, name, newAccountID }, { signal }) => {
    try {
      const client = writeClient();
      const initial = await preflight(client, volumeID, undefined, snapshotID);
      const accountID = newAccountID ?? initial.source.accountID;
      checkAccounts(initial.source.accountID, accountID);
      if (accountID !== initial.source.accountID) {
        const snapshot = snapshotID === undefined ? "" : `, snapshot ${snapshotID}`;
        if (!await approve(server, `Clone ${describe(initial.source)}${snapshot} to ${JSON.stringify(name)} in account ${accountID}? This makes the source data available in another account.`, signal)) {
          return notApproved();
        }
        const current = await preflight(client, volumeID, undefined, snapshotID);
        if (!isDeepStrictEqual(current, initial)) throw new Refusal("The source changed during confirmation. Review it and try again.");
      }
      const params = { volumeID, name, newAccountID: accountID, ...(snapshotID === undefined ? {} : { snapshotID }) };
      return await submit(client, { method: "CloneVolume", params }, signal);
    } catch (error) {
      return notStarted(error);
    }
  });

  server.registerTool("copy_volume", {
    title: "Overwrite a SolidFire volume with another volume or snapshot",
    description: "Replace destination contents by ID. Sizes must match. Stop the workload and unmount the destination before approving, and check volume_job_status before remounting. No copy runs without an MCP confirmation form.",
    inputSchema: z.strictObject({ volumeID: positiveID, dstVolumeID: positiveID, snapshotID: positiveID.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async ({ volumeID, dstVolumeID, snapshotID }, { signal }) => {
    try {
      if (volumeID === dstVolumeID) throw new Refusal("Source and destination volume IDs must be different.");
      const client = writeClient();
      const initial = await preflight(client, volumeID, dstVolumeID, snapshotID);
      const destination = initial.destination!;
      checkAccounts(initial.source.accountID, destination.accountID);
      const snapshot = snapshotID === undefined ? "" : `, snapshot ${snapshotID}`;
      if (!await approve(server, `Overwrite ${describe(destination)} with data from ${describe(initial.source)}${snapshot}? Stop the workload and unmount the destination before approving. Destination writes during the copy are lost. Wait for completion before remounting.`, signal)) {
        return notApproved();
      }
      const current = await preflight(client, volumeID, dstVolumeID, snapshotID);
      if (!isDeepStrictEqual(current, initial)) throw new Refusal("The source or destination changed during confirmation. Review the volumes and try again.");
      const params = { volumeID, dstVolumeID, ...(snapshotID === undefined ? {} : { snapshotID }) };
      return await submit(client, { method: "CopyVolume", params }, signal);
    } catch (error) {
      return notStarted(error);
    }
  });

  server.registerTool("volume_job_status", {
    title: "Check a SolidFire clone or copy job",
    description: "Check a recent clone or copy handle returned by this server process without consuming the Element async result.",
    inputSchema: z.strictObject({ asyncHandle: positiveID }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ asyncHandle }) => {
    const job = jobs.get(asyncHandle);
    if (!job) return response({ status: "unknown", asyncHandle, reason: "No matching recent clone or copy submitted by this server process." });
    try {
      const result = asyncSchema.parse(await writeClient().callVolumeWorkspace("GetAsyncResult", { asyncHandle, keepResult: true }));
      const status = result.status === "running" ? "running"
        : result.error != null ? "failed" : result.result != null ? "succeeded" : "unknown";
      return response({ status, asyncHandle, ...job });
    } catch {
      return response({ status: "unknown", asyncHandle, ...job, reason: "Could not verify the job against Element." }, true);
    }
  });
}
