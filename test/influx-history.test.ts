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
    registerOptionalInfluxTools(server, {});
  });
  try {
    assert.deepEqual((await disabled.client.listTools()).tools.map((tool) => tool.name), ["existing_tool"]);
  } finally {
    await disabled.close();
  }
  const enabled = await connectedServer((server) => registerOptionalInfluxTools(server, {
    INFLUX_ENABLED: "true", INFLUX_HOST: "https://influxdb:8181",
    INFLUX_DATABASE: "sfc", INFLUX_TOKEN: "token",
  }));
  try {
    assert.deepEqual((await enabled.client.listTools()).tools.map((tool) => tool.name).sort(), [
      "get_cluster_capacity_history", "get_volume_performance_history",
    ]);
  } finally {
    await enabled.close();
  }
});

test("history tools use bounded parameterized queries and preserve missing samples", async () => {
  const calls: Array<{ sql: string; params: Record<string, string> }> = [];
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async (sql, params) => {
    calls.push({ sql, params });
    return [{ bucket: "2026-01-01T00:00:00", sample_count: 1, mean_iops: null }];
  }));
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
    assert.match(JSON.stringify(result), /Historical QoS limits/);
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

test("history query failures are returned as tool errors", async () => {
  const connection = await connectedServer((server) => registerInfluxHistoryTools(server, async () => {
    throw new Error("InfluxDB query returned HTTP 401.");
  }));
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
