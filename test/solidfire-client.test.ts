import assert from "node:assert/strict";
import test from "node:test";

import type { SolidFireConfig } from "../src/config.js";
import {
  ALLOWED_METHODS,
  SolidFireClient,
  type JsonRpcSender,
} from "../src/solidfire-client.js";

const config: SolidFireConfig = {
  clusterHost: "cluster.example.test",
  clusterPort: 443,
  nodeHost: "node.example.test",
  nodePort: 442,
  username: "fixture-user",
  password: "fixture-password",
  apiVersion: "12.7",
  rejectUnauthorized: true,
  requestTimeoutMs: 5_000,
};

test("routes TestConnectSvip to the configured per-node endpoint", async () => {
  const calls: Array<{ endpoint: URL; method: string }> = [];
  const sender: JsonRpcSender = async (endpoint, body) => {
    calls.push({ endpoint, method: body.method });
    return { id: body.id, result: { connected: true } };
  };
  const client = new SolidFireClient(config, sender);

  await client.call("TestConnectSvip");

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.endpoint.hostname, "node.example.test");
  assert.equal(calls[0]?.endpoint.port, "442");
  assert.equal(calls[0]?.endpoint.pathname, "/json-rpc/12.7");
  assert.equal(calls[0]?.method, "TestConnectSvip");
});

test("routes cluster tools to the MVIP and redacts returned secrets", async () => {
  const sender: JsonRpcSender = async (endpoint, body) => {
    assert.equal(endpoint.hostname, "cluster.example.test");
    return {
      id: body.id,
      result: {
        accounts: [{ initiatorSecret: "secret", targetSecret: "secret" }],
      },
    };
  };

  const client = new SolidFireClient(config, sender);
  const result = await client.call<{ accounts: object[] }>(
    "GetClusterStructure",
  );

  assert.deepEqual(result, {
    accounts: [
      {
        initiatorSecret: "<redacted>",
        targetSecret: "<redacted>",
      },
    ],
  });
});

test("the operational allowlist contains only the supported read-only methods", () => {
  assert.deepEqual([...ALLOWED_METHODS], [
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
  ]);
});

test("node endpoint configuration is required for TestConnectSvip", async () => {
  const { nodeHost: _nodeHost, ...withoutNode } = config;
  const client = new SolidFireClient(withoutNode);

  await assert.rejects(
    () => client.call("TestConnectSvip"),
    /requires SF_NODE_HOST/,
  );
});
