import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { getAccountAnalysis, getVolumeQoSAnalysis } from "./qos-analysis.js";
import { SolidFireClient } from "./solidfire-client.js";

interface InfluxConfig {
  endpoint: URL;
  database: string;
  token: string;
  rootCaCert?: string;
}

type QueryParams = Record<string, string>;
type Query = (sql: string, params: QueryParams) => Promise<unknown[]>;

function required(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

export function loadInfluxConfig(environment: NodeJS.ProcessEnv = process.env): InfluxConfig | undefined {
  const enabled = environment.INFLUX_ENABLED;
  if (enabled === undefined || enabled === "false") return undefined;
  if (enabled !== "true") throw new Error("INFLUX_ENABLED must be true, false, or unset.");

  let host: URL;
  try {
    host = new URL(required(environment, "INFLUX_HOST"));
  } catch {
    throw new Error("INFLUX_HOST must be a valid HTTPS URL.");
  }
  if (host.protocol !== "https:" || host.username || host.password || host.search || host.hash || host.pathname !== "/") {
    throw new Error("INFLUX_HOST must be an HTTPS origin without credentials, path, query, or fragment.");
  }
  const rootCaCert = environment.INFLUX_ROOT_CA_CERT?.trim();
  return {
    endpoint: new URL("/api/v3/query_sql", host),
    database: required(environment, "INFLUX_DATABASE"),
    token: required(environment, "INFLUX_TOKEN"),
    ...(rootCaCert ? { rootCaCert } : {}),
  };
}

export async function queryInflux(
  config: InfluxConfig,
  sql: string,
  params: QueryParams,
): Promise<unknown[]> {
  const ca = config.rootCaCert ? await readFile(config.rootCaCert) : undefined;
  const payload = JSON.stringify({ db: config.database, q: sql, params, format: "json" });
  return new Promise((resolve, reject) => {
    const request = httpsRequest(config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      },
      ...(ca ? { ca } : {}),
      timeout: 30_000,
    }, (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 1_048_576) {
          request.destroy(new Error("InfluxDB response exceeded 1 MiB."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("aborted", () => reject(new Error("InfluxDB response was interrupted.")));
      response.on("end", () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`InfluxDB query returned HTTP ${response.statusCode ?? "unknown"}.`));
          return;
        }
        try {
          const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!Array.isArray(value)) throw new Error("Expected an array.");
          resolve(value);
        } catch (error) {
          reject(new Error("InfluxDB query returned an invalid JSON result.", { cause: error }));
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("InfluxDB query timed out.")));
    request.on("error", reject);
    request.end(payload);
  });
}

const cluster = z.string().min(1).max(255).describe("Exact SFC cluster name.");
const lookbackHours = z.number().int().min(1).max(720).default(24)
  .describe("Hours ending now to query, from 1 to 720; default 24.");
const volumeID = z.number().int().nonnegative().safe().describe("SolidFire volume ID.");
const policyID = z.number().int().nonnegative().safe().describe("SolidFire QoS policy ID.");
const historyLimit = 1000;

function windowFor(hours: number) {
  const end = new Date();
  const start = new Date(end.getTime() - hours * 3_600_000);
  const bucketMinutes = [5, 15, 60, 360, 1440].find((minutes) => hours * 60 / minutes <= 200);
  if (bucketMinutes === undefined) throw new Error("Unable to select a history bucket size.");
  return { start: start.toISOString(), end: end.toISOString(), bucketMinutes };
}

type VolumeHistoryInput = { cluster: string; volumeID: number };
type HistoryWindow = ReturnType<typeof windowFor>;

function volumeParams(input: VolumeHistoryInput, window: HistoryWindow): QueryParams {
  return { cluster: input.cluster, volume_id: String(input.volumeID), start: window.start, end: window.end };
}

function volumePerformanceRows(query: Query, input: VolumeHistoryInput, window: HistoryWindow): Promise<unknown[]> {
  return query(
    `SELECT DATE_BIN(INTERVAL '${window.bucketMinutes} minutes', time) AS bucket,
      COUNT(*) AS sample_count, MIN(time) AS first_sample, MAX(time) AS last_sample,
      AVG(actual_iops) AS mean_iops, MAX(actual_iops) AS max_sampled_iops,
      AVG(normalized_iops) AS mean_normalized_iops,
      AVG(latency_usec) AS mean_latency_usec, MAX(latency_usec) AS max_sampled_latency_usec,
      AVG(throttle) AS mean_throttle, MAX(throttle) AS max_sampled_throttle,
      MIN(burst_io_credit) AS min_burst_io_credit
     FROM volume_performance
     WHERE "cluster" = $cluster AND "id" = $volume_id AND time >= $start AND time < $end
     GROUP BY 1 ORDER BY 1`,
    volumeParams(input, window),
  );
}

function volumePolicyRows(query: Query, input: VolumeHistoryInput, window: HistoryWindow): Promise<unknown[]> {
  return query(
    `WITH samples AS (
      SELECT time, "name", qos_policy_id,
        ROW_NUMBER() OVER (ORDER BY time) AS position,
        ROW_NUMBER() OVER (ORDER BY time DESC) AS reverse_position,
        LAG(time) OVER (ORDER BY time) AS previous_sample_time,
        LAG(qos_policy_id) OVER (ORDER BY time) AS previous_policy_id
      FROM volumes
      WHERE "cluster" = $cluster AND "id" = $volume_id AND time >= $start AND time < $end
     )
     SELECT time, "name", qos_policy_id, previous_sample_time, previous_policy_id,
       position = 1 AS is_first_sample, reverse_position = 1 AS is_last_sample
     FROM samples
     WHERE position = 1 OR reverse_position = 1 OR qos_policy_id IS DISTINCT FROM previous_policy_id
     ORDER BY time LIMIT ${historyLimit + 1}`,
    volumeParams(input, window),
  );
}

async function checkCluster(client: SolidFireClient, clusterName: string): Promise<void> {
  const info = z.object({ clusterInfo: z.object({ name: z.string() }) }).safeParse(
    await client.call<unknown>("GetClusterInfo"),
  );
  if (!info.success) throw new Error("GetClusterInfo returned an unexpected response shape.");
  if (info.data.clusterInfo.name !== clusterName) {
    throw new Error("The requested SFC cluster does not match the configured SolidFire cluster name.");
  }
}

function nonZeroUsage(blocks: string | null, size: string | null) {
  const nonZeroBytes = blocks === null ? null : (BigInt(blocks) * 4096n).toString();
  const percent = nonZeroBytes === null || size === null || BigInt(size) === 0n
    ? null : Number(nonZeroBytes) / Number(size) * 100;
  return { nonZeroBlocks: blocks, nonZeroBytes, provisionedBytes: size, percent };
}

async function volumeSnapshots(client: SolidFireClient, volumeID: number) {
  const parsed = z.object({
    snapshots: z.array(z.object({
      snapshotID: z.number().int().nonnegative().safe(),
      volumeID: z.number().int().nonnegative().safe(),
      name: z.string(),
      createTime: z.string().refine((value) => Number.isFinite(Date.parse(value))),
      status: z.string().optional(),
    })),
  }).safeParse(await client.call<unknown>("ListSnapshots", { volumeID }));
  if (!parsed.success) throw new Error("ListSnapshots returned an unexpected response shape.");
  const snapshots = parsed.data.snapshots;
  const ids = new Set<number>();
  for (const snapshot of snapshots) {
    if (snapshot.volumeID !== volumeID || ids.has(snapshot.snapshotID)) {
      throw new Error("ListSnapshots returned an unexpected volume or duplicate snapshot ID.");
    }
    ids.add(snapshot.snapshotID);
  }
  snapshots.sort((a, b) => Date.parse(a.createTime) - Date.parse(b.createTime) || a.snapshotID - b.snapshotID);
  return { count: snapshots.length, oldest: snapshots[0] ?? null, newest: snapshots.at(-1) ?? null };
}

export function registerInfluxHistoryTools(server: McpServer, query: Query, clientFactory: () => SolidFireClient): void {
  server.registerTool("get_volume_performance_history", {
    title: "Get historical SolidFire volume performance",
    description: "Query sampled SFC volume IOPS, latency, throttling and burst credit from InfluxDB for one cluster and volume.",
    inputSchema: { cluster, volumeID, lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const window = windowFor(input.lookbackHours);
    const rows = await volumePerformanceRows(query, input, window);
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, volumeID: input.volumeID, ...window, rows,
      warnings: [
        "Values are collected samples; bucket averages and sampled maxima can miss peaks. Empty buckets are omitted.",
        "Do not infer historical QoS limits from current configuration; compare separately collected policy snapshots.",
      ],
    }, null, 2) }] };
  });

  server.registerTool("get_volume_qos_policy_history", {
    title: "Get historical volume QoS policy assignments",
    description: "Return the first and last sampled assignments and observed policy ID changes for one volume.",
    inputSchema: { cluster, volumeID, lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const window = windowFor(input.lookbackHours);
    const { start, end } = window;
    const rows = await volumePolicyRows(query, input, window);
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, volumeID: input.volumeID, start, end,
      rows: rows.slice(0, historyLimit), truncated: rows.length > historyLimit,
      warnings: [
        "Changes are bounded by consecutive collection times, not exact change times; changes between samples may be missed.",
        "Policy IDs are returned as collected, including zero or missing values; they do not establish historical policy limits.",
        "If truncated, later changes and the last sample are not included.",
      ],
    }, null, 2) }] };
  });

  server.registerTool("get_volume_history_analysis", {
    title: "Analyze volume history and snapshots",
    description: "Combine live volume QoS and snapshots with sampled volume performance, non-zero blocks, size and policy changes.",
    inputSchema: {
      cluster, volumeID,
      lookbackHours: z.number().int().min(1).max(720).default(720)
        .describe("Hours ending now to query, from 1 to 720; default 720 (30 days)."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const client = clientFactory();
    await checkCluster(client, input.cluster);
    const window = windowFor(input.lookbackHours);
    const params = volumeParams(input, window);
    const [current, snapshots, performance, policyRows, sizeRows, rawFullness] = await Promise.all([
      getVolumeQoSAnalysis(client, input.volumeID),
      volumeSnapshots(client, input.volumeID),
      volumePerformanceRows(query, input, window),
      volumePolicyRows(query, input, window),
      query(
        `WITH samples AS (
          SELECT time, total_size,
            ROW_NUMBER() OVER (ORDER BY time) AS position,
            ROW_NUMBER() OVER (ORDER BY time DESC) AS reverse_position,
            LAG(time) OVER (ORDER BY time) AS previous_sample_time,
            LAG(total_size) OVER (ORDER BY time) AS previous_size
          FROM volumes
          WHERE "cluster" = $cluster AND "id" = $volume_id AND time >= $start AND time < $end
         )
         SELECT time, CAST(total_size AS VARCHAR) AS size_bytes,
           previous_sample_time, CAST(previous_size AS VARCHAR) AS previous_size_bytes,
           position = 1 AS is_first_sample, reverse_position = 1 AS is_last_sample
         FROM samples
         WHERE position = 1 OR reverse_position = 1 OR total_size IS DISTINCT FROM previous_size
         ORDER BY time LIMIT ${historyLimit + 1}`,
        params,
      ),
      query(
        `SELECT DATE_BIN(INTERVAL '${window.bucketMinutes} minutes', time) AS bucket,
          COUNT(*) AS sample_count, MIN(time) AS first_sample, MAX(time) AS last_sample,
          CAST(LAST_VALUE(non_zero_blocks ORDER BY time) AS VARCHAR) AS non_zero_blocks,
          CAST(LAST_VALUE(volume_size ORDER BY time) AS VARCHAR) AS volume_size_bytes
         FROM volume_performance
         WHERE "cluster" = $cluster AND "id" = $volume_id AND time >= $start AND time < $end
         GROUP BY 1 ORDER BY 1`,
        params,
      ),
    ]);
    const decimal = z.string().regex(/^\d+$/).nullable().optional();
    const fullnessRows = z.array(z.object({
      bucket: z.string(), last_sample: z.string(),
      non_zero_blocks: decimal, volume_size_bytes: decimal,
    }).passthrough()).safeParse(rawFullness);
    if (!fullnessRows.success) throw new Error("InfluxDB volume fullness query returned an unexpected response shape.");
    const currentFullness = nonZeroUsage(
      current.stats?.nonZeroBlocks == null ? null : String(current.stats.nonZeroBlocks),
      current.volume.totalSizeBytes == null ? null : String(current.volume.totalSizeBytes),
    );
    const warnings = [
      ...current.warnings,
      "Non-zero blocks are 4 KiB blocks measured after garbage collection; they are not filesystem usage or physical consumption.",
      "SFC and API reads are not atomic; names and volume IDs can be reused. Matching cluster names do not prove cluster identity.",
      "Historical changes are bounded by collection times; changes and peaks between samples may be missed. Empty buckets are omitted.",
      "A snapshot count and oldest/newest snapshots describe currently returned snapshots, not deleted or historical snapshots.",
      "Historical policy IDs are as collected; zero or missing values do not establish historical policy limits.",
      "Truncated change histories omit later changes and possibly the last sample.",
    ];
    if (currentFullness.percent === null) warnings.push("Current non-zero-block usage percentage is unavailable.");
    if (currentFullness.percent !== null && currentFullness.percent >= 90) {
      warnings.push("Non-zero-block usage is at least 90% of provisioned capacity; check filesystem usage and discard/trim behavior. This is not a diagnosis.");
    }
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, volumeID: input.volumeID, ...window,
      current: { ...current, fullness: currentFullness },
      snapshots,
      history: {
        performance,
        policyAssignments: { rows: policyRows.slice(0, historyLimit), truncated: policyRows.length > historyLimit },
        sizeChanges: { rows: sizeRows.slice(0, historyLimit), truncated: sizeRows.length > historyLimit },
        fullness: fullnessRows.data.map((row) => ({
          ...row, usage: nonZeroUsage(row.non_zero_blocks ?? null, row.volume_size_bytes ?? null),
        })),
      },
      warnings,
    }, null, 2) }] };
  });

  server.registerTool("get_qos_policy_history", {
    title: "Get historical QoS policy snapshots",
    description: "Return collected QoS policy definitions for one cluster and policy ID.",
    inputSchema: { cluster, policyID, lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const { start, end } = windowFor(input.lookbackHours);
    const rows = await query(
      `SELECT time, qos_policy_id, qos_policy_name,
        qos_policy_qos_min_iops, qos_policy_qos_max_iops, qos_policy_qos_burst_iops
       FROM qos_policies
       WHERE "cluster" = $cluster AND qos_policy_id = CAST($policy_id AS BIGINT)
         AND time >= $start AND time < $end
       ORDER BY time LIMIT ${historyLimit + 1}`,
      { cluster: input.cluster, policy_id: String(input.policyID), start, end },
    );
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, policyID: input.policyID, start, end,
      rows: rows.slice(0, historyLimit), truncated: rows.length > historyLimit,
      warnings: [
        "Policy definitions are periodic snapshots; changes between samples may be missed.",
        "A policy snapshot and a volume assignment sampled at different times do not prove the policy limits in effect at either time.",
        "No rows means no matching snapshots were collected in this window; it does not prove that the policy did not exist.",
      ],
    }, null, 2) }] };
  });

  server.registerTool("get_cluster_capacity_history", {
    title: "Get historical SolidFire cluster capacity",
    description: "Query sampled SFC cluster capacity trends from InfluxDB for one cluster.",
    inputSchema: { cluster, lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const window = windowFor(input.lookbackHours);
    const rows = await query(
      `SELECT DATE_BIN(INTERVAL '${window.bucketMinutes} minutes', time) AS bucket,
        COUNT(*) AS sample_count, MIN(time) AS first_sample, MAX(time) AS last_sample,
        CAST(LAST_VALUE(used_space ORDER BY time) AS VARCHAR) AS used_space,
        CAST(LAST_VALUE(max_used_space ORDER BY time) AS VARCHAR) AS max_used_space,
        CAST(LAST_VALUE(provisioned_space ORDER BY time) AS VARCHAR) AS provisioned_space,
        CAST(LAST_VALUE(max_provisioned_space ORDER BY time) AS VARCHAR) AS max_provisioned_space
       FROM cluster_capacity
       WHERE "name" = $cluster AND time >= $start AND time < $end
       GROUP BY 1 ORDER BY 1`,
      { cluster: input.cluster, start: window.start, end: window.end },
    );
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, ...window, rows,
      warnings: [
        "Capacity values are decimal byte strings to preserve integer precision, using the last sample in each bucket; empty buckets are omitted.",
        "Capacity changes and data gaps can make trend extrapolations misleading.",
      ],
    }, null, 2) }] };
  });

  server.registerTool("get_account_performance_history", {
    title: "Analyze historical account performance",
    description: "Compare sampled account workload with current minimum IOPS, using recent SFC volume ownership samples.",
    inputSchema: { cluster, accountID: z.number().int().nonnegative().safe(), lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const client = clientFactory();
    await checkCluster(client, input.cluster);
    const current = await getAccountAnalysis(client);
    const window = windowFor(input.lookbackHours);
    const rows = await query(
      `WITH joined AS (
        SELECT p.time, p."id", p.actual_iops, p.normalized_iops, p.throttle, v.account_id,
          ROW_NUMBER() OVER (PARTITION BY p."id", p.time ORDER BY v.time DESC) AS position
        FROM volume_performance p
        LEFT JOIN volumes v ON p."cluster" = v."cluster" AND p."id" = v."id"
          AND v.time <= p.time AND v.time >= p.time - INTERVAL '15 minutes'
          AND v.time >= $metadata_start AND v.time < $end
        WHERE p."cluster" = $cluster AND p.time >= $start AND p.time < $end
       ), per_volume AS (
        SELECT DATE_BIN(INTERVAL '${window.bucketMinutes} minutes', time) AS bucket,
          account_id, "id", COUNT(*) AS samples, COUNT(actual_iops) AS iops_samples,
          COUNT(normalized_iops) AS normalized_samples, COUNT(throttle) AS throttle_samples,
          SUM(CASE WHEN throttle > 0 THEN 1 ELSE 0 END) AS throttled_samples,
          AVG(actual_iops) AS mean_iops, AVG(normalized_iops) AS mean_normalized_iops,
          MAX(throttle) AS max_throttle, MIN(time) AS first_sample, MAX(time) AS last_sample
        FROM joined
        WHERE position = 1 AND (account_id = $account_id OR account_id IS NULL)
        GROUP BY 1, account_id, "id"
       )
       SELECT bucket, account_id, COUNT(*) AS observed_volumes, SUM(samples) AS samples,
         SUM(iops_samples) AS iops_samples, SUM(normalized_samples) AS normalized_samples,
         SUM(throttle_samples) AS throttle_samples, SUM(throttled_samples) AS throttled_samples,
         CASE WHEN SUM(iops_samples) = SUM(samples) THEN SUM(mean_iops) ELSE NULL END AS sum_volume_mean_iops,
         CASE WHEN SUM(normalized_samples) = SUM(samples) THEN SUM(mean_normalized_iops) ELSE NULL END AS sum_volume_mean_normalized_iops,
         MAX(max_throttle) AS max_throttle, MIN(first_sample) AS first_sample, MAX(last_sample) AS last_sample
       FROM per_volume GROUP BY bucket, account_id ORDER BY bucket LIMIT 401`,
      {
        cluster: input.cluster, account_id: String(input.accountID), start: window.start, end: window.end,
        metadata_start: new Date(Date.parse(window.start) - 15 * 60_000).toISOString(),
      },
    );
    const parsed = z.array(z.object({ account_id: z.string().nullable().optional() }).passthrough()).safeParse(rows);
    if (!parsed.success) throw new Error("InfluxDB account performance query returned an unexpected response shape.");
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, accountID: input.accountID, ...window,
      currentAsOf: current.generatedAt,
      currentAccount: current.accounts.find((account) => account.accountID === input.accountID) ?? null,
      rows: parsed.data.filter((row) => row.account_id === String(input.accountID)),
      unattributedClusterSamples: parsed.data.filter((row) => row.account_id == null),
      truncated: rows.length > 400,
      warnings: [
        "Current minimum IOPS covers active volumes only and may not have applied during the historical window; historical minimums are not inferred.",
        "Matching cluster names do not prove the SFC data and live cluster share an identity; names may be reused.",
        "Samples are attributed using the latest preceding volume ownership sample at most 15 minutes old; changes between samples and reused IDs can cause misattribution.",
        "Unattributed samples are for the entire cluster and cannot be assigned to this account. Missing performance samples are not counted.",
        "The sum of per-volume bucket means is not necessarily a simultaneous account mean or peak, especially with gaps, differing sample times or volume membership changes.",
        "Throttle counts cover individual observed volume samples, not time throttled; sampling can miss brief bursts and peaks.",
        "If truncated, later buckets are omitted. API and collector reads are not atomic.",
      ],
    }, null, 2) }] };
  });
}

export function registerOptionalInfluxTools(
  server: McpServer,
  environment: NodeJS.ProcessEnv = process.env,
  clientFactory: () => SolidFireClient,
): void {
  const config = loadInfluxConfig(environment);
  if (config) registerInfluxHistoryTools(server, (sql, params) => queryInflux(config, sql, params), clientFactory);
}
