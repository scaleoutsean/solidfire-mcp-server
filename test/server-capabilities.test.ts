import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { createDocumentationServer } from "../src/documentation.js";
import { registerDocumentationTools } from "../src/documentation.js";
import { registerSolidFireTools } from "../src/operations.js";
import { registerPowerShellMatcher } from "../src/powershell-matcher.js";
import { SolidFireClient } from "../src/solidfire-client.js";
import { registerVolumeWorkspaceTools } from "../src/volume-workspaces.js";
import { McpServer as Server } from "@modelcontextprotocol/sdk/server/mcp.js";

async function listTools(server: McpServer): Promise<string[]> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    return tools.map((tool) => tool.name).sort();
  } finally {
    await client.close();
    await server.close();
  }
}

test("public documentation server exposes only documentation tools", async () => {
  assert.deepEqual(await listTools(createDocumentationServer()), [
    "get_api_catalog",
    "get_api_method",
    "get_request_example",
    "search_api_methods",
  ]);
});

test("local server capabilities include the read-only operational tools", async () => {
  const server = new Server({ name: "test-local", version: "1.0.0" });
  registerDocumentationTools(server);
  registerPowerShellMatcher(server);
  registerVolumeWorkspaceTools(server, {}, () => assert.fail("Tool listing must not connect to SolidFire."));
  registerSolidFireTools(
    server,
    () =>
      new SolidFireClient({
        clusterHost: "cluster.example.test",
        clusterPort: 443,
        nodePort: 442,
        username: "fixture-user",
        password: "fixture-password",
        apiVersion: "12.7",
        rejectUnauthorized: true,
        requestTimeoutMs: 5_000,
      }),
  );

  assert.deepEqual(await listTools(server), [
    "find_volumes",
    "get_account_analysis",
    "get_api",
    "get_api_catalog",
    "get_api_method",
    "get_cluster_structure",
    "get_csi_analysis",
    "get_limits",
    "get_qos_analysis",
    "get_qos_policy_analysis",
    "get_request_example",
    "get_volume_qos_analysis",
    "list_schedules",
    "search_api_methods",
    "suggest_powershell_parameter",
    "test_connect_svip",
  ]);
});
