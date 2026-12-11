import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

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

function windowFor(hours: number) {
  const end = new Date();
  const start = new Date(end.getTime() - hours * 3_600_000);
  const bucketMinutes = [5, 15, 60, 360, 1440].find((minutes) => hours * 60 / minutes <= 200);
  if (bucketMinutes === undefined) throw new Error("Unable to select a history bucket size.");
  return { start: start.toISOString(), end: end.toISOString(), bucketMinutes };
}

export function registerInfluxHistoryTools(server: McpServer, query: Query): void {
  server.registerTool("get_volume_performance_history", {
    title: "Get historical SolidFire volume performance",
    description: "Query sampled SFC volume IOPS, latency, throttling and burst credit from InfluxDB for one cluster and volume.",
    inputSchema: { cluster, volumeID, lookbackHours },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (input) => {
    const window = windowFor(input.lookbackHours);
    const rows = await query(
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
      { cluster: input.cluster, volume_id: String(input.volumeID), start: window.start, end: window.end },
    );
    return { content: [{ type: "text", text: JSON.stringify({
      cluster: input.cluster, volumeID: input.volumeID, ...window, rows,
      warnings: [
        "Values are collected samples; bucket averages and sampled maxima can miss peaks. Empty buckets are omitted.",
        "Historical QoS limits are not available in the observed SFC schema; do not infer them from current configuration.",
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
}

export function registerOptionalInfluxTools(
  server: McpServer,
  environment: NodeJS.ProcessEnv = process.env,
): void {
  const config = loadInfluxConfig(environment);
  if (config) registerInfluxHistoryTools(server, (sql, params) => queryInflux(config, sql, params));
}
