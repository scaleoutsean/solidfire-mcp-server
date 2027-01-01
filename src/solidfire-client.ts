import { readFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";

import type { SolidFireConfig } from "./config.js";
import { redactSensitiveValues } from "./redact.js";

export const ALLOWED_METHODS = [
  "GetClusterStructure",
  "TestConnectSvip",
  "GetAPI",
  "ListSchedules",
  "GetLimits",
  "GetClusterCapacity",
  "GetClusterInfo",
  "GetAccountEfficiency",
  "ListAllNodes",
  "ListActiveVolumes",
  "ListAccounts",
  "ListVolumes",
  "ListQoSPolicies",
  "ListVolumeStats",
  "ListSnapshots",
] as const;

export type AllowedMethod = (typeof ALLOWED_METHODS)[number];
const BULK_BACKUP_METHODS = ["GetReport", "ListBulkVolumeJobs", "GetAsyncResult", "ListEvents", "StartBulkVolumeRead"] as const;
export type BulkBackupMethod = (typeof BULK_BACKUP_METHODS)[number];
const VOLUME_WORKSPACE_METHODS = ["CloneVolume", "CopyVolume", "GetAsyncResult"] as const;
type VolumeWorkspaceMethod = (typeof VOLUME_WORKSPACE_METHODS)[number];

export interface JsonRpcRequest {
  method: AllowedMethod | BulkBackupMethod | VolumeWorkspaceMethod;
  params: Record<string, unknown>;
  id: number;
}

interface JsonRpcError {
  code?: number | string;
  message?: string;
  name?: string;
}

interface JsonRpcResponse<T> {
  id?: number;
  result?: T;
  error?: JsonRpcError;
}

export type JsonRpcSender = (
  endpoint: URL,
  body: JsonRpcRequest,
  config: SolidFireConfig,
) => Promise<unknown>;

function endpointFor(config: SolidFireConfig, method: JsonRpcRequest["method"]): URL {
  if (method === "TestConnectSvip") {
    if (!config.nodeHost) {
      throw new Error(
        "TestConnectSvip requires SF_NODE_HOST to target the per-node API.",
      );
    }
    return new URL(
      `/json-rpc/${config.apiVersion}`,
      `https://${config.nodeHost}:${config.nodePort}`,
    );
  }

  return new URL(
    `/json-rpc/${config.apiVersion}`,
    `https://${config.clusterHost}:${config.clusterPort}`,
  );
}

function safeApiError(error: JsonRpcError): Error {
  const message = error.message ?? error.name ?? "SolidFire API request failed.";
  return new Error(`SolidFire API error${error.code ? ` ${error.code}` : ""}: ${message}`);
}

export async function sendJsonRpc(
  endpoint: URL,
  body: JsonRpcRequest,
  config: SolidFireConfig,
): Promise<unknown> {
  const ca = config.rootCaCert
    ? await readFile(config.rootCaCert)
    : undefined;
  const payload = JSON.stringify(body);
  const authorization = Buffer.from(
    `${config.username}:${config.password}`,
    "utf8",
  ).toString("base64");

  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      endpoint,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          Authorization: `Basic ${authorization}`,
        },
        ...(ca ? { ca } : {}),
        rejectUnauthorized: config.rejectUnauthorized,
        timeout: config.requestTimeoutMs,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let bytes = 0;

        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          const limit = body.method === "GetReport" ? 32 * 1_048_576 : 1_048_576;
          if (bytes > limit) {
            request.destroy(new Error(`SolidFire response exceeded ${limit / 1_048_576} MiB.`));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(
              new Error(`SolidFire API returned HTTP ${response.statusCode ?? "unknown"}.`),
            );
            return;
          }

          try {
            resolve(JSON.parse(raw));
          } catch (error) {
            reject(
              new Error("SolidFire API returned invalid JSON.", { cause: error }),
            );
          }
        });
      },
    );

    request.on("timeout", () => {
      request.destroy(new Error("SolidFire API request timed out."));
    });
    request.on("error", reject);
    request.end(payload);
  });
}

export class SolidFireClient {
  readonly #config: SolidFireConfig;
  readonly #sender: JsonRpcSender;

  constructor(config: SolidFireConfig, sender: JsonRpcSender = sendJsonRpc) {
    this.#config = config;
    this.#sender = sender;
  }

  get verifiesTls(): boolean {
    return this.#config.rejectUnauthorized;
  }

  async callVolumeWorkspace(method: VolumeWorkspaceMethod, params: Record<string, unknown>): Promise<unknown> {
    if (!this.verifiesTls || !VOLUME_WORKSPACE_METHODS.includes(method)) {
      throw new Error("Volume workspace operations require a supported RPC and verified cluster TLS.");
    }
    const response = (await this.#sender(
      endpointFor(this.#config, method),
      { method, params, id: 1 },
      this.#config,
    )) as JsonRpcResponse<unknown>;
    if (!response || typeof response !== "object" || response.error || !("result" in response)) {
      throw new Error("Element did not return a usable volume workspace result.");
    }
    return response.result;
  }

  async callBulkBackup(method: BulkBackupMethod, params: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.verifiesTls || !BULK_BACKUP_METHODS.includes(method)) {
      throw new Error("Bulk backup requires a supported RPC and verified cluster TLS.");
    }
    const response = (await this.#sender(
      endpointFor(this.#config, method),
      { method, params, id: 1 },
      this.#config,
    )) as JsonRpcResponse<unknown>;
    if (!response || typeof response !== "object" || response.error || !("result" in response)) {
      throw new Error("Element did not return a usable bulk backup result.");
    }
    return response.result;
  }

  async call<T>(
    method: AllowedMethod,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    if (!ALLOWED_METHODS.includes(method)) {
      throw new Error(`SolidFire method ${method} is not allowlisted.`);
    }

    const response = (await this.#sender(
      endpointFor(this.#config, method),
      { method, params, id: 1 },
      this.#config,
    )) as JsonRpcResponse<T>;

    if (response.error) {
      throw safeApiError(response.error);
    }
    if (!("result" in response)) {
      throw new Error("SolidFire API response did not contain a result.");
    }

    return redactSensitiveValues(response.result) as T;
  }
}
