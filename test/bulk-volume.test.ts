import assert from "node:assert/strict";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { inspectS3Prefix } from "../src/bulk-backup-s3.js";
import type { CheckPrefix } from "../src/bulk-backup-s3.js";
import { registerBulkBackupTools } from "../src/bulk-volume.js";
import { SolidFireClient } from "../src/solidfire-client.js";
import type { JsonRpcRequest } from "../src/solidfire-client.js";

async function fixture(t: TestContext, options: {
  jobs?: object[];
  checkPrefix?: CheckPrefix;
  approval?: (prompt: string) => { action: "accept"; content: Record<string, string> } | { action: "decline" };
  lostStart?: boolean;
  beforeStart?: () => Promise<void>;
  freeSlots?: number;
  asyncResult?: object;
  events?: object[];
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "sf-backup-test-"));
  const path = join(dir, "backup.json");
  await writeFile(path, JSON.stringify({
    clusterConcurrencyLimit: 16,
    ...(options.freeSlots === undefined ? {} : { free_slots_per_node: options.freeSlots }),
    profiles: { s3: {
      endpoint: "https://objects.example.test:9443", bucket: "test-bucket", region: "us-east-1",
      format: "uncompressed", accessKeyIdEnv: "TEST_ACCESS", secretAccessKeyEnv: "TEST_SECRET",
    } },
  }));
  t.after(async () => {
    await unlink(join(`${path}.state`, "jobs.json")).catch(() => undefined);
    await rmdir(`${path}.state`).catch(() => undefined);
    await unlink(path);
    await rmdir(dir);
  });
  const calls: JsonRpcRequest[] = [];
  const sf = new SolidFireClient({
    clusterHost: "cluster.example.test", clusterPort: 443, nodePort: 442, username: "user",
    password: "fixture-cluster-secret", apiVersion: "12.7", rejectUnauthorized: true, requestTimeoutMs: 5_000,
  }, async (_endpoint, request) => {
    calls.push(request);
    const { method } = request;
    if (method === "StartBulkVolumeRead") {
      await options.beforeStart?.();
      if (options.lostStart) throw new Error("fixture-s3-secret");
    }
    const results = {
      GetClusterInfo: { clusterInfo: { name: "prod", uniqueID: "gjqn" } },
      ListVolumes: { volumes: [{ volumeID: 53, name: "vol01", totalSize: 1073741824 }] },
      ListVolumeStats: { volumeStats: [{ volumeID: 53, nonZeroBlocks: 250000 }] },
      GetLimits: { bulkVolumeJobsPerNodeMax: 10, bulkVolumeJobsPerVolumeMax: 2 },
      GetReport: {
        services: [{ serviceID: 7, nodeID: 2 }, { serviceID: 8, nodeID: 3 }],
        slices: [{ volumeID: 53, primary: 7 }, { volumeID: 55, primary: 7 }, { volumeID: 56, primary: 8 }],
      },
      ListBulkVolumeJobs: { bulkVolumeJobs: options.jobs ?? [] },
      ListEvents: { events: options.events ?? [] },
      StartBulkVolumeRead: { asyncHandle: 389, key: "fixture-private-key", url: "https://private.example.test" },
      GetAsyncResult: options.asyncResult ?? {
        status: "complete", resultType: "BulkVolume", result: { volumeID: 53, bvID: 29,
          message: "fixture-s3-secret. Backup manifest is prod-gjqn/vol01-53/monday/SFManifest.2026-01-01T00.00.00Z." },
      },
    };
    assert.ok(method in results, method);
    return { id: request.id, result: results[method as keyof typeof results] };
  });
  const env = { SF_BACKUP_CONFIG: path, TEST_ACCESS: "fixture-s3-access", TEST_SECRET: "fixture-s3-secret" };
  async function connect() {
    const server = new McpServer({ name: "fixture", version: "1.0.0" });
    registerBulkBackupTools(server, env, () => sf, options.checkPrefix ?? (async () => "empty"));
    const client = new Client({ name: "client", version: "1.0.0" },
      options.approval ? { capabilities: { elicitation: { form: {} } } } : {});
    if (options.approval) {
      const handler = options.approval;
      client.setRequestHandler(ElicitRequestSchema, ({ params }) => handler(params.message));
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    t.after(async () => { await client.close(); await server.close(); });
    return client;
  }
  async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: args });
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /fixture-(s3|private|cluster)|private\.example/);
    if (Array.isArray(result.content) && result.content[0]?.type === "text") {
      return JSON.parse(result.content[0].text);
    }
    assert.fail("Expected a text tool result");
  }
  return { calls, connect, call, journal: () => readFile(join(`${path}.state`, "jobs.json"), "utf8") };
}

test("starts a slash-delimited full-volume backup and checks its retained result from another connection", async (t) => {
  const f = await fixture(t);
  const initial = await f.connect();
  const started = await f.call(initial, "start_backup", { volumeID: 53, profile: "s3", suffix: "monday" });
  assert.equal(started.status, "submitted");
  assert.equal(started.sizeBytes, 1073741824);
  assert.match(started.utilizationNotice, /non-zero blocks/);
  assert.deepEqual(f.calls.find((r) => r.method === "StartBulkVolumeRead")?.params, {
    volumeID: 53, format: "uncompressed", script: "bv_internal.py",
    scriptParameters: {
      range: { lba: 0, blocks: 262144 },
      write: {
        awsAccessKeyID: "fixture-s3-access", awsSecretAccessKey: "fixture-s3-secret", endpoint: "s3",
        hostname: "objects.example.test:9443", bucket: "test-bucket", prefix: "prod-gjqn/vol01-53/monday/",
      },
    },
  });
  assert.doesNotMatch(await f.journal(), /fixture-s3-secret|fixture-s3-access/);
  const other = await f.connect();
  const completed = await f.call(other, "backup_status", { asyncHandle: 389 });
  assert.equal(completed.status, "succeeded");
  assert.equal(completed.bulkVolumeID, 29);
  assert.equal(completed.manifestKey, "prod-gjqn/vol01-53/monday/SFManifest.2026-01-01T00.00.00Z");
  assert.deepEqual(f.calls.find((r) => r.method === "GetAsyncResult")?.params, { asyncHandle: 389, keepResult: true });
});

test("reserves the ninth-node-job boundary, including jobs started outside this server", async (t) => {
  const jobs = Array.from({ length: 9 }, (_, i) => ({
    key: `job-${i}`, status: "running", type: i === 0 ? "write" : "read", srcVolumeID: 55,
  }));
  const f = await fixture(t, { jobs });
  const client = await f.connect();
  const args = { volumeID: 53, profile: "s3" };
  const refused = await f.call(client, "start_backup", args);
  assert.equal(refused.status, "busy");
  assert.equal(refused.active.node, 9);
  assert.ok(!f.calls.some((r) => r.method === "StartBulkVolumeRead"));
  jobs.pop();
  assert.equal((await f.call(client, "start_backup", args)).status, "submitted");
});

test("applies the cluster and volume ceilings even when the target node has headroom", async (t) => {
  const jobs = Array.from({ length: 16 }, (_, i) => ({
    key: `job-${i}`, status: "running", type: "read", srcVolumeID: i < 2 ? 53 : 56,
  }));
  const f = await fixture(t, { jobs });
  const client = await f.connect();
  const args = { volumeID: 53, profile: "s3" };
  const otherJob = jobs.pop()!;
  const volumeBusy = await f.call(client, "start_backup", args);
  assert.equal(volumeBusy.status, "busy");
  assert.deepEqual(volumeBusy.active, { cluster: 15, node: 2, volume: 2 });
  jobs.shift();
  jobs.push(otherJob, { ...otherJob, key: "extra" });
  const clusterBusy = await f.call(client, "start_backup", args);
  assert.equal(clusterBusy.status, "busy");
  assert.deepEqual(clusterBusy.active, { cluster: 16, node: 1, volume: 1 });
  jobs.pop();
  assert.equal((await f.call(client, "start_backup", args)).status, "submitted");
});

test("fails closed on an unverified destination when the client cannot confirm", async (t) => {
  const f = await fixture(t, { checkPrefix: async () => "unverified" });
  const result = await f.call(await f.connect(), "start_backup", { volumeID: 53, profile: "s3" });
  assert.equal(result.status, "not_started");
  assert.equal(result.prefixState, "unverified");
  assert.match(result.suggestedSuffix, /^\d+$/);
  assert.ok(!f.calls.some((r) => r.method === "StartBulkVolumeRead"));
});

test("uses server-originated MCP approval, rechecks a modified suffix, and refuses changed risk", async (t) => {
  let checked = 0;
  const prompts: string[] = [];
  const f = await fixture(t, {
    checkPrefix: async (_target, prefix) => {
      if (prefix.endsWith("/new-run/")) return ++checked === 1 ? "unverified" : "occupied";
      assert.equal(prefix, "prod-gjqn/vol01-53");
      return "occupied";
    },
    approval(prompt) {
      prompts.push(prompt);
      return { action: "accept", content: prompts.length === 1
        ? { decision: "modify", suffix: "new-run" } : { decision: "reuse" } };
    },
  });

  const result = await f.call(await f.connect(), "start_backup", { volumeID: 53, profile: "s3" });
  assert.equal(result.status, "not_started");
  assert.match(prompts[0] ?? "", /test-bucket\/prod-gjqn\/vol01-53 is occupied/);
  assert.match(prompts[1] ?? "", /vol01-53\/new-run\/ is unverified/);
  assert.ok(!f.calls.some((r) => r.method === "StartBulkVolumeRead"));
});

test("explicit client approval allows an occupied prefix, and status reports a nested failure", async (t) => {
  const f = await fixture(t, {
    checkPrefix: async () => "occupied",
    approval: () => ({ action: "accept", content: { decision: "reuse" } }),
    asyncResult: {
      status: "complete", resultType: "BulkVolume", error: { volumeID: 53, bvID: 29, message: "fixture-s3-secret" },
    },
  });
  const client = await f.connect();
  const started = await f.call(client, "start_backup", { volumeID: 53, profile: "s3", suffix: "monday" });
  assert.equal(started.status, "submitted");
  for (let i = 0; i < 2; i++) {
    assert.equal((await f.call(client, "backup_status", { asyncHandle: started.asyncHandle })).status, "failed");
  }
  assert.deepEqual(f.calls.filter((r) => r.method === "GetAsyncResult").map((r) => r.params), [
    { asyncHandle: 389, keepResult: true }, { asyncHandle: 389, keepResult: true },
  ]);
});

test("finds the manifest in a successful event only when its volume and bulk job match", async (t) => {
  const root = "prod-gjqn/vol01-53/monday/";
  const manifestKey = `${root}SFManifest.2026-01-01T00.00.00Z`;
  const createTime = "2026-01-01T00:00:00.123456Z";
  const success = (bvID: number, volumeID: number, key: string) => ({
    eventInfoType: "bulkOpEvent",
    details: { type: "read", result: "succeeded", bvID, volumeID, message: `Backup manifest is ${key}.` },
  });
  const f = await fixture(t, {
    asyncResult: { status: "complete", resultType: "BulkVolume", createTime, result: { volumeID: 53, bvID: 29 } },
    events: [
      success(30, 53, `${root}SFManifest.2026-01-01T00.01.00Z`),
      success(29, 56, `${root}SFManifest.2026-01-01T00.02.00Z`),
      success(29, 53, "unrelated/SFManifest.2026-01-01T00.03.00Z"),
      success(29, 53, manifestKey),
    ],
  });
  const client = await f.connect();
  await f.call(client, "start_backup", { volumeID: 53, profile: "s3", suffix: "monday" });
  const status = await f.call(client, "backup_status", { asyncHandle: 389 });
  assert.equal(status.status, "succeeded");
  assert.equal(status.manifestKey, manifestKey);
  assert.deepEqual(f.calls.find((r) => r.method === "ListEvents")?.params, {
    eventType: "bulkOpEvent", startReportTime: createTime, maxEvents: 100,
  });
});

test("retains an ambiguous submission and refuses to retry its destination after reconnecting", async (t) => {
  const f = await fixture(t, { lostStart: true });
  const args = { volumeID: 53, profile: "s3", suffix: "monday" };
  assert.equal((await f.call(await f.connect(), "start_backup", args)).status, "unknown");
  assert.equal((await f.call(await f.connect(), "start_backup", args)).status, "busy");
  assert.equal(f.calls.filter((r) => r.method === "StartBulkVolumeRead").length, 1);
});

test("serializes admissions across connections using the same journal", async (t) => {
  let markEntered!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { markEntered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const f = await fixture(t, { beforeStart: () => {
    markEntered();
    return held;
  } });
  const first = await f.connect();
  const second = await f.connect();
  const args = { volumeID: 53, profile: "s3" };
  const pending = f.call(first, "start_backup", args);
  try {
    await Promise.race([entered, pending.then(() => assert.fail("Start RPC not reached"))]);
    const competing = await f.call(second, "start_backup", { ...args, suffix: "other" });
    assert.equal(competing.status, "busy");
    assert.equal(f.calls.filter((r) => r.method === "StartBulkVolumeRead").length, 1);
  } finally {
    release();
  }
  assert.equal((await pending).status, "submitted");
});

test("detects the slashless run marker and ignores a known child run for the unsuffixed backup", async () => {
  const root = "prod-gjqn/vol01-53";
  const run = `${root}/monday`;
  assert.equal(await inspectS3Prefix(`${run}/`, true, async ({ Prefix }) => {
    assert.equal(Prefix, run);
    return { Prefix, IsTruncated: false, Contents: [{ Key: run, Size: 0 }] };
  }), "occupied");
  for (const ownObjects of [false, true]) {
    assert.equal(await inspectS3Prefix(root, false, async ({ Prefix }) => {
      assert.ok(Prefix);
      if (Prefix === root) {
        return { Prefix, IsTruncated: false, CommonPrefixes: [{ Prefix: `${root}/` }] };
      }
      return {
        Prefix, IsTruncated: false, Contents: [{ Key: run, Size: 0 }],
        CommonPrefixes: [{ Prefix: `${run}/` }, ...(ownObjects ? [{ Prefix: `${root}/segments/` }] : [])],
      };
    }), ownObjects ? "occupied" : "empty");
  }
});
