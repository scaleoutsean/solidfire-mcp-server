import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import {
  loadInfluxConfig,
  registerInfluxHistoryTools,
  registerOptionalInfluxTools,
} from "../src/influx-history.js";
import { SolidFireClient } from "../src/solidfire-client.js";

const fixtureConfig = {
  clusterHost: "example.test", clusterPort: 443, nodePort: 442,
  username: "test", password: "test", apiVersion: "12.7",
  rejectUnauthorized: true, requestTimeoutMs: 5000,
};
const clientFactory = () => new SolidFireClient(fixtureConfig, async (_endpoint, body) => {
  if (body.method === "GetClusterInfo") return { result: { clusterInfo: { name: "prod" } } };
  if (body.method === "GetClusterStructure") return { result: { accounts: [{ accountID: 3, username: "csi" }] } };
  if (body.method === "ListActiveVolumes") {
    return { result: { volumes: body.params.startVolumeID === 0 ? [{
      volumeID: 1, accountID: 3, name: "example", status: "active",
      totalSize: 2 ** 30, qos: { minIOPS: 50, maxIOPS: 100, burstIOPS: 150 },
    }] : [] } };
  }
  throw new Error(`Unexpected method ${body.method}`);
});

async function connectedServer(register: (server: McpServer) => void) {
  const server = new McpServer({ name: "test-server", version: "1.0.0" });
  register(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test("Influx tools are opt-in and enabled configuration is validated", async () => {
  assert.equal(loadInfluxConfig({}), undefined);
  assert.equal(loadInfluxConfig({ INFLUX_ENABLED: "false" }), undefined);
  assert.throws(() => loadInfluxConfig({ INFLUX_ENABLED: "yes" }), /INFLUX_ENABLED/);
  assert.throws(() => loadInfluxConfig({ INFLUX_ENABLED: "true" }), /INFLUX_HOST/);
  assert.throws(() => loadInfluxConfig({
    INFLUX_ENABLED: "true", INFLUX_HOST: "http://influxdb:8181",
    INFLUX_DATABASE: "sfc", INFLUX_TOKEN: "token",
  }), /HTTPS origin/);
  const disabled = await connectedServer((server) => {
    server.registerTool("existing_tool", {}, () => ({ content: [] }));
    registerOptionalInfluxTools(server, {}, clientFactory);
  });
  try {
    assert.deepEqual((await disabled.client.listTools()).tools.map((tool) => tool.name), ["existing_tool"]);
  } finally {
    await disabled.close();
  }
  const enabled = await connectedServer((server) => registerOptionalInfluxTools(server, {
    INFLUX_ENABLED: "true", INFLUX_HOST: "https://influxdb:8181",
    INFLUX_DATABASE: "sfc", INFLUX_TOKEN: "token",
  }, clientFactory));
  try {
    assert.deepEqual((await enabled.client.listTools()).tools.map((tool) => tool.name).sort(), [
      "get_account_performance_history", "get_cluster_capacity_history", "get_qos_policy_history",
      "get_volume_history_analysis", "get_volume_performance_history", "get_volume_qos_policy_history",
    ]);
  } finally {
    await enabled.close();
  }
});

function volumeHistoryClient(options: { missingStats?: boolean; emptySnapshots?: boolean; badSnapshot?: boolean } = {}) {
  return new SolidFireClient(fixtureConfig, async (_endpoint, body) => {
    if (body.method === "GetClusterInfo") return { result: { clusterInfo: { name: "prod" } } };
    if (body.method === "ListVolumes") return { result: { volumes: [{
      volumeID: 7, accountID: 3, name: "data", status: "active", totalSize: 409600,
      qosPolicyID: 1, qos: { minIOPS: 50, maxIOPS: 150, burstIOPS: 300 },
    }] } };
    if (body.method === "ListVolumeStats") return { result: { volumeStats: options.missingStats ? [] : [{
      volumeID: 7, timestamp: "2026-01-01T00:00:00Z", nonZeroBlocks: 90, actualIOPS: 12,
    }] } };
    if (body.method === "ListQoSPolicies") return { result: { qosPolicies: [{
      qosPolicyID: 1, name: "bronze", qos: { minIOPS: 50, maxIOPS: 150, burstIOPS: 300 }, volumeIDs: [7],
    }] } };
    if (body.method === "ListSnapshots") {
      assert.deepEqual(body.params, { volumeID: 7 });
      return { result: { snapshots: options.emptySnapshots ? [] : [
        { volumeID: options.badSnapshot ? 8 : 7, snapshotID: 2, name: "new", createTime: "2026-01-03T00:00:00Z" },
        { volumeID: 7, snapshotID: 1, name: "old", createTime: "2026-01-01T00:00:00Z" },
      ] } };
    }
    throw new Error(`Unexpected method ${body.method}`);
  });
}

test("volume history combines current data with sampled changes and snapshots", async () => {
  const calls: Array<{ sql: string; params: Record<string, string> }> = [];
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("LAG(qos_policy_id)")) return [{ time: "2026-01-01", qos_policy_id: 1 }];
    if (sql.includes("LAG(total_size)")) return [{ time: "2026-01-01", size_bytes: "409600" }];
    if (sql.includes("LAST_VALUE(non_zero_blocks")) return [{
      bucket: "2026-01-01", last_sample: "2026-01-01T01:00:00",
      non_zero_blocks: "90", volume_size_bytes: "409600",
    }];
    if (sql.includes("AVG(actual_iops)")) return [{ bucket: "2026-01-01", mean_iops: 12 }];
    throw new Error("Unexpected query");
  }, () => volumeHistoryClient()));
  try {
    const result = await connection.client.callTool({
      name: "get_volume_history_analysis", arguments: { cluster: "prod", volumeID: 7 },
    });
    assert.notEqual(result.isError, true);
    assert.ok(Array.isArray(result.content));
    const content = result.content[0];
    assert.ok(content && content.type === "text" && typeof content.text === "string");
    const data = JSON.parse(content.text);
    assert.equal(Date.parse(data.end) - Date.parse(data.start), 720 * 3_600_000);
    assert.equal(data.bucketMinutes, 360);
    assert.equal(data.current.volume.policy.name, "bronze");
    assert.equal(data.current.volume.totalSizeBytes, 409600);
    assert.equal(data.current.fullness.nonZeroBytes, "368640");
    assert.equal(data.current.fullness.percent, 90);
    assert.match(JSON.stringify(data.warnings), /discard\/trim/);
    assert.equal(data.history.fullness[0].usage.percent, 90);
    assert.equal(data.history.sizeChanges.rows[0].size_bytes, "409600");
    assert.equal(data.history.policyAssignments.rows[0].qos_policy_id, 1);
    assert.equal(data.snapshots.count, 2);
    assert.equal(data.snapshots.oldest.name, "old");
    assert.equal(data.snapshots.newest.name, "new");
    assert.equal(calls.length, 4);
    assert.ok(calls.every((call) => call.params.volume_id === "7" && call.params.cluster === "prod"));
    const wrongCluster = await connection.client.callTool({
      name: "get_volume_history_analysis", arguments: { cluster: "other", volumeID: 7 },
    });
    assert.equal(wrongCluster.isError, true);
    assert.equal(calls.length, 4);
    const invalidWindow = await connection.client.callTool({
      name: "get_volume_history_analysis", arguments: { cluster: "prod", volumeID: 7, lookbackHours: 721 },
    });
    assert.equal(invalidWindow.isError, true);
    assert.equal(calls.length, 4);
  } finally {
    await connection.close();
  }
});

test("volume history preserves unavailable fullness and handles no or invalid snapshots", async () => {
  for (const badSnapshot of [false, true]) {
    const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async () => [], () =>
      volumeHistoryClient({ missingStats: true, emptySnapshots: !badSnapshot, badSnapshot })));
    try {
      const result = await connection.client.callTool({
        name: "get_volume_history_analysis", arguments: { cluster: "prod", volumeID: 7, lookbackHours: 1 },
      });
      if (badSnapshot) {
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /unexpected volume/);
      } else {
        assert.notEqual(result.isError, true);
        assert.ok(Array.isArray(result.content));
        const content = result.content[0];
        assert.ok(content && content.type === "text" && typeof content.text === "string");
        const data = JSON.parse(content.text);
        assert.equal(data.current.fullness.percent, null);
        assert.equal(data.snapshots.count, 0);
        assert.equal(data.snapshots.oldest, null);
        assert.deepEqual(data.history.fullness, []);
        assert.match(JSON.stringify(data.warnings), /percentage is unavailable/);
      }
    } finally {
      await connection.close();
    }
  }
});

test("volume history flags truncated changes and reports query errors", async () => {
  for (const fail of [false, true]) {
    const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql) => {
      if (fail) throw new Error("InfluxDB unavailable");
      if (sql.includes("LAG(total_size)") || sql.includes("LAG(qos_policy_id)")) {
        return Array.from({ length: 1001 }, (_, index) => ({ index }));
      }
      return [];
    }, () => volumeHistoryClient({ emptySnapshots: true })));
    try {
      const result = await connection.client.callTool({
        name: "get_volume_history_analysis", arguments: { cluster: "prod", volumeID: 7 },
      });
      if (fail) {
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /InfluxDB unavailable/);
      } else {
        assert.notEqual(result.isError, true);
        assert.ok(Array.isArray(result.content));
        const content = result.content[0];
        assert.ok(content && content.type === "text" && typeof content.text === "string");
        const data = JSON.parse(content.text);
        assert.equal(data.history.sizeChanges.truncated, true);
        assert.equal(data.history.sizeChanges.rows.length, 1000);
        assert.equal(data.history.policyAssignments.truncated, true);
      }
    } finally {
      await connection.close();
    }
  }
});

test("history tools use bounded parameterized queries and preserve missing samples", async () => {
  const calls: Array<{ sql: string; params: Record<string, string> }> = [];
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql, params) => {
    calls.push({ sql, params });
    return [{ bucket: "2026-01-01T00:00:00", sample_count: 1, mean_iops: null }];
  }, clientFactory));
  try {
    const cluster = "cluster' OR true --";
    const result = await connection.client.callTool({
      name: "get_volume_performance_history",
      arguments: { cluster, volumeID: 7, lookbackHours: 24 },
    });
    assert.notEqual(result.isError, true);
    assert.equal(calls[0]?.params.cluster, cluster);
    assert.equal(calls[0]?.params.volume_id, "7");
    assert.ok(!calls[0]?.sql.includes(cluster));
    assert.match(calls[0]?.sql ?? "", /"cluster" = \$cluster AND "id" = \$volume_id/);
    assert.equal(Date.parse(calls[0]!.params.end!) - Date.parse(calls[0]!.params.start!), 24 * 3_600_000);
    assert.match(JSON.stringify(result), /historical QoS limits/);
    assert.match(JSON.stringify(result), /mean_iops/);

    await connection.client.callTool({
      name: "get_cluster_capacity_history",
      arguments: { cluster: "one", lookbackHours: 720 },
    });
    assert.match(calls[1]?.sql ?? "", /INTERVAL '360 minutes'/);
    assert.match(calls[1]?.sql ?? "", /"name" = \$cluster/);
    assert.match(calls[1]?.sql ?? "", /CAST\(LAST_VALUE\(used_space ORDER BY time\) AS VARCHAR\)/);
    const invalid = await connection.client.callTool({
      name: "get_cluster_capacity_history",
      arguments: { cluster: "one", lookbackHours: 721 },
    });
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, 2);
  } finally {
    await connection.close();
  }
});

test("policy tools return independently timed samples and bound results", async () => {
  const calls: Array<{ sql: string; params: Record<string, string> }> = [];
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes("FROM qos_policies")) return Array.from({ length: 1001 }, (_, index) => ({ index }));
    return [
      { time: "2026-01-01T00:00:00", qos_policy_id: 0, is_first_sample: true },
      { time: "2026-01-01T00:05:00", previous_sample_time: "2026-01-01T00:00:00", previous_policy_id: 0, qos_policy_id: 1 },
    ];
  }, clientFactory));
  try {
    const assignment = await connection.client.callTool({
      name: "get_volume_qos_policy_history",
      arguments: { cluster: "prod' --", volumeID: 9, lookbackHours: 2 },
    });
    assert.notEqual(assignment.isError, true);
    assert.equal(calls[0]?.params.cluster, "prod' --");
    assert.equal(calls[0]?.params.volume_id, "9");
    assert.match(calls[0]?.sql ?? "", /IS DISTINCT FROM previous_policy_id/);
    assert.match(JSON.stringify(assignment), /previous_sample_time/);
    assert.match(JSON.stringify(assignment), /between samples may be missed/);
    const snapshots = await connection.client.callTool({
      name: "get_qos_policy_history",
      arguments: { cluster: "prod", policyID: 1 },
    });
    assert.notEqual(snapshots.isError, true);
    assert.equal(calls[1]?.params.policy_id, "1");
    assert.match(calls[1]?.sql ?? "", /CAST\(\$policy_id AS BIGINT\)/);
    assert.ok(Array.isArray(snapshots.content));
    const content = snapshots.content[0];
    assert.ok(content && content.type === "text" && typeof content.text === "string");
    const result = JSON.parse(content.text);
    assert.equal(result.truncated, true);
    assert.equal(result.rows.length, 1000);
    const invalid = await connection.client.callTool({
      name: "get_qos_policy_history",
      arguments: { cluster: "prod", policyID: -1 },
    });
    assert.equal(invalid.isError, true);
    assert.equal(calls.length, 2);
  } finally {
    await connection.close();
  }
});

test("account history reports attribution gaps and rejects a different cluster", async () => {
  let queries = 0;
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql, params) => {
    queries++;
    assert.equal(params.account_id, "3");
    assert.match(sql, /v\.time <= p\.time AND v\.time >= p\.time - INTERVAL '15 minutes'/);
    assert.equal(Date.parse(params.start!) - Date.parse(params.metadata_start!), 15 * 60_000);
    return [
      { bucket: "2026-01-01", account_id: "3", samples: 2, sum_volume_mean_iops: 20 },
      { bucket: "2026-01-01", samples: 1 },
    ];
  }, clientFactory));
  try {
    const reply = await connection.client.callTool({
      name: "get_account_performance_history", arguments: { cluster: "prod", accountID: 3 },
    });
    assert.notEqual(reply.isError, true);
    assert.ok(Array.isArray(reply.content));
    const content = reply.content[0];
    assert.ok(content && content.type === "text" && typeof content.text === "string");
    const data = JSON.parse(content.text);
    assert.equal(data.currentAccount.minimumIOPS, 50);
    assert.equal(data.currentAccount.accountName, "csi");
    assert.equal(data.rows[0].sum_volume_mean_iops, 20);
    assert.equal(data.unattributedClusterSamples[0].samples, 1);
    assert.match(JSON.stringify(data.warnings), /historical minimums are not inferred/);
    const mismatch = await connection.client.callTool({
      name: "get_account_performance_history", arguments: { cluster: "other", accountID: 3 },
    });
    assert.equal(mismatch.isError, true);
    assert.equal(queries, 1);
  } finally {
    await connection.close();
  }
});

test("history query failures are returned as tool errors", async () => {
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async () => {
    throw new Error("InfluxDB query returned HTTP 401.");
  }, clientFactory));
  try {
    const result = await connection.client.callTool({
      name: "get_cluster_capacity_history",
      arguments: { cluster: "one" },
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /HTTP 401/);
  } finally {
    await connection.close();
  }
});
