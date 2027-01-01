import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { SolidFireClient } from "../src/solidfire-client.js";
import type { JsonRpcRequest } from "../src/solidfire-client.js";
import { registerVolumeWorkspaceTools } from "../src/volume-workspaces.js";

const source = { volumeID: 53, accountID: 10, name: "golden", totalSize: 1073741824, status: "active" };
const destination = { ...source, volumeID: 86, name: "workspace" };
const copyArgs = { volumeID: 53, dstVolumeID: 86 };
const cloneArgs = { volumeID: 53, name: "agent-workspace" };

async function fixture(t: TestContext, options: {
  volumes?: readonly (typeof source)[];
  snapshot?: { volumeID: number; totalSize: number };
  approve?: (message: string) => boolean;
  pairs?: string;
  insecure?: boolean;
  loseSubmission?: boolean;
} = {}) {
  const calls: JsonRpcRequest[] = [];
  const prompts: string[] = [];
  const volumes = options.volumes ?? [{ ...source }, { ...destination }];
  let jobResult: object = { status: "running" };
  const sf = new SolidFireClient({
    clusterHost: "cluster.example.test", clusterPort: 443, nodePort: 442, username: "operator",
    password: "fixture-secret", apiVersion: "12.7", rejectUnauthorized: !options.insecure, requestTimeoutMs: 5_000,
  }, async (_endpoint, request) => {
    calls.push(request);
    if (options.loseSubmission && ["CloneVolume", "CopyVolume"].includes(request.method)) throw new Error("fixture-secret");
    const start = Number(request.params.startVolumeID ?? 1);
    const page = volumes.filter(({ volumeID }) => volumeID >= start).slice(0, Number(request.params.limit ?? volumes.length));
    const results = {
      ListVolumes: { volumes: page },
      ListSnapshots: { snapshots: [{ snapshotID: 7, status: "done",
        ...(options.snapshot ?? { volumeID: source.volumeID, totalSize: source.totalSize }) }] },
      CloneVolume: { asyncHandle: 43, cloneID: 8, volumeID: 99 },
      CopyVolume: { asyncHandle: 42, cloneID: 7 },
      GetAsyncResult: jobResult,
    };
    assert.ok(request.method in results, request.method);
    return { id: request.id, result: results[request.method as keyof typeof results] };
  });
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  registerVolumeWorkspaceTools(server, {
    SF_VOLUME_WORKSPACES_ENABLED: "true", SF_VOLUME_ACCOUNT_PAIRS: options.pairs,
  }, () => sf);
  const client = new Client({ name: "client", version: "1.0.0" },
    options.approve ? { capabilities: { elicitation: { form: {} } } } : {});
  if (options.approve) {
    const approve = options.approve;
    client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
      prompts.push(params.message);
      return { action: "accept", content: { decision: approve(params.message) ? "yes" : "no" } };
    });
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as { type: string; text: string }[];
    assert.equal(content?.type, "text");
    assert.doesNotMatch(content.text, /fixture-secret/);
    return { isError: result.isError, value: () => JSON.parse(content.text) };
  }
  return { calls, prompts, call, setJobResult: (result: object) => { jobResult = result; } };
}

test("lookup returns all exact-name account matches across pages without selecting a volume", async (t) => {
  const volumes = Array.from({ length: 251 }, (_, i) => ({
    ...source, volumeID: i + 1, name: i === 0 || i === 250 ? "golden" : "Golden",
  }));
  volumes[1] = { ...volumes[1]!, accountID: 20, name: "golden" };
  const f = await fixture(t, { volumes });
  const result = (await f.call("find_volumes", { accountID: 10, name: "golden" })).value();
  assert.deepEqual(result.matches, [volumes[0], volumes[250]]);
  assert.deepEqual(f.calls.map((call) => call.params.startVolumeID), [1, 251]);
  assert.deepEqual(f.calls[0]?.params.accounts, [10]);
  assert.equal(f.calls[0]?.params.volumeName, "golden");
  assert.equal((await f.call("copy_volume", { volumeID: "golden", dstVolumeID: 86 })).isError, true);
  assert.equal(f.calls.length, 2);
});

test("clones a verified snapshot in the source account and polls its non-consuming handle", async (t) => {
  const f = await fixture(t);
  assert.deepEqual((await f.call("clone_volume", { ...cloneArgs, snapshotID: 7 })).value(), {
    status: "submitted", asyncHandle: 43, operation: "clone", volumeID: 99, cloneID: 8,
  });
  assert.deepEqual(f.calls[2]?.params, { ...cloneArgs, snapshotID: 7, newAccountID: 10 });
  assert.deepEqual(f.calls.find((call) => call.method === "ListSnapshots")?.params, { volumeID: 53, snapshotID: 7 });
  assert.equal((await f.call("volume_job_status", { asyncHandle: 43 })).value().status, "running");
  f.setJobResult({ status: "complete", result: { volumeID: 99 } });
  assert.equal((await f.call("volume_job_status", { asyncHandle: 43 })).value().status, "succeeded");
  f.setJobResult({ status: "complete", error: { message: "fixture-secret" } });
  assert.equal((await f.call("volume_job_status", { asyncHandle: 43 })).value().status, "failed");
  assert.deepEqual(f.calls.at(-1)?.params, { asyncHandle: 43, keepResult: true });
  const before = f.calls.length;
  assert.equal((await f.call("volume_job_status", { asyncHandle: 44 })).value().status, "unknown");
  assert.equal(f.calls.length, before);
});

test("copy refuses self-copy, mismatched sizes, wrong snapshots, and requests without approval", async (t) => {
  for (const [label, args, options, reason] of [
    ["self-copy", { ...copyArgs, dstVolumeID: 53 }, {}, /different/],
    ["larger destination", copyArgs, { volumes: [source, { ...destination, totalSize: source.totalSize * 2 }] }, /identical/],
    ["wrong snapshot", { ...copyArgs, snapshotID: 7 }, { snapshot: { volumeID: 54, totalSize: source.totalSize } }, /snapshot of volume/],
    ["different snapshot size", { ...copyArgs, snapshotID: 7 }, { snapshot: { volumeID: 53, totalSize: source.totalSize / 2 } }, /identical/],
    ["no form", copyArgs, {}, /approval/],
    ["default No", copyArgs, { approve: () => false }, /approval/],
    ["insecure cluster", copyArgs, { insecure: true }, /TLS/],
  ] as const) {
    await t.test(label, async (t) => {
      const f = await fixture(t, options);
      const result = (await f.call("copy_volume", args)).value();
      assert.equal(result.status, "not_started");
      assert.match(result.reason, reason);
      assert.ok(!f.calls.some((call) => call.method === "CopyVolume"));
    });
  }
});

test("confirmed copy rechecks both volumes before overwriting the exact destination", async (t) => {
  const volumes = [{ ...source }, { ...destination }];
  let change = true;
  const f = await fixture(t, { volumes, approve: () => {
    if (change) volumes[1]!.name = "renamed";
    return true;
  } });
  assert.match((await f.call("copy_volume", copyArgs)).value().reason, /changed during confirmation/);
  assert.match(f.prompts[0]!, /"workspace" \(volume 86, account 10.*"golden" \(volume 53, account 10.*unmount/);
  assert.deepEqual(f.calls.map((call) => call.method), ["ListVolumes", "ListVolumes"]);
  change = false;
  assert.deepEqual((await f.call("copy_volume", copyArgs)).value(), {
    status: "submitted", asyncHandle: 42, operation: "copy", volumeID: 86, cloneID: 7,
  });
  assert.deepEqual(f.calls.at(-1), { method: "CopyVolume", params: copyArgs, id: 1 });
});

test("only configured directional cross-account transfers can be approved", async (t) => {
  const volumes = [source, { ...destination, accountID: 20 }];
  const disabled = await fixture(t, { volumes, approve: () => true });
  assert.match((await disabled.call("copy_volume", copyArgs)).value().reason, /Cross-account/);
  assert.match((await disabled.call("clone_volume", { ...cloneArgs, newAccountID: 20 })).value().reason, /Cross-account/);
  assert.equal(disabled.prompts.length, 0);
  assert.ok(disabled.calls.every((call) => call.method === "ListVolumes"));

  const enabled = await fixture(t, { volumes, pairs: "[[10,20]]", approve: () => true });
  assert.match((await enabled.call("copy_volume", { volumeID: 86, dstVolumeID: 53 })).value().reason, /Cross-account/);
  assert.equal((await enabled.call("copy_volume", copyArgs)).value().status, "submitted");
  assert.equal((await enabled.call("clone_volume", { ...cloneArgs, newAccountID: 20 })).value().status, "submitted");
  assert.match(enabled.prompts[1]!, /account 10.*account 20/);
  assert.equal(enabled.calls.at(-1)?.params.newAccountID, 20);
});

test("a lost submission response is not retried or reported as not started", async (t) => {
  const f = await fixture(t, { loseSubmission: true });
  const result = (await f.call("clone_volume", cloneArgs)).value();
  assert.equal(result.status, "submission_unknown");
  assert.equal(f.calls.filter((call) => call.method === "CloneVolume").length, 1);
});
