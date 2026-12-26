import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { registerPowerShellMatcher, suggestParameter } from "../src/powershell-matcher.js";

const parameters = [
  { name: "VolumeID", aliases: ["vid"] },
  { name: "StartVolumeID", aliases: [] },
  { name: "AccountID", aliases: [] },
];

test("suggests a unique close parameter including omissions and transpositions", () => {
  assert.equal(suggestParameter(parameters, "VolumID"), "VolumeID");
  assert.equal(suggestParameter(parameters, "VolmID"), "VolumeID");
  assert.equal(suggestParameter(parameters, "VoluMeDI"), "VolumeID");
  assert.equal(suggestParameter(parameters, "unrelated"), null);
});

test("does not suggest for names, aliases, abbreviations, or tied matches", () => {
  assert.equal(suggestParameter(parameters, "volumeid"), null);
  assert.equal(suggestParameter(parameters, "vid"), null);
  assert.equal(suggestParameter(parameters, "vol"), null);
  assert.equal(suggestParameter([
    { name: "AccountID", aliases: [] },
    { name: "Accounts", aliases: [] },
  ], "Account"), null);
  assert.equal(suggestParameter([
    { name: "VolumeID", aliases: [] },
    { name: "VolumeIP", aliases: [] },
  ], "VolumeI"), null);
  assert.equal(suggestParameter([
    { name: "VolumeID", aliases: [] },
    { name: "VolumeIP", aliases: [] },
  ], "VolumeIX"), null);
});

test("tool accepts only command and parameter names", async () => {
  const server = new McpServer({ name: "test", version: "1" });
  let commandSeen = "";
  registerPowerShellMatcher(server, async (command) => {
    commandSeen = command;
    return parameters;
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({
      name: "suggest_powershell_parameter",
      arguments: { command: "Get-SFVolume", parameter: "VolmID" },
    });
    assert.equal(commandSeen, "Get-SFVolume");
    assert.deepEqual(result.content, [{ type: "text", text: '{"suggestion":"VolumeID"}' }]);
    for (const args of [
      { command: "Get-SFVolume", parameter: "VolmID", value: "secret" },
      { command: "Get-SFVolume -Password secret", parameter: "VolmID" },
      { command: "Get-SFVolume", parameter: "-VolmID" },
    ]) {
      const invalid = await client.callTool({ name: "suggest_powershell_parameter", arguments: args });
      assert.equal(invalid.isError, true);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

test("loads installed PowerShell metadata without executing the cmdlet", async (t) => {
  const probe = spawnSync("pwsh", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "exit 0"]);
  if (probe.error && "code" in probe.error && probe.error.code === "ENOENT") {
    t.skip("PowerShell is not installed");
    return;
  }
  assert.equal(probe.status, 0);
  const originalPath = process.env.PSModulePath;
  process.env.PSModulePath = path.resolve("test/fixtures/powershell");
  const server = new McpServer({ name: "test", version: "1" });
  registerPowerShellMatcher(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const result = await client.callTool({
      name: "suggest_powershell_parameter",
      arguments: { command: "Get-SFVolume", parameter: "VolmID" },
    });
    assert.deepEqual(result.content, [{ type: "text", text: '{"suggestion":"VolumeID"}' }]);
    const alias = await client.callTool({
      name: "suggest_powershell_parameter",
      arguments: { command: "Get-SFVolume", parameter: "aid" },
    });
    assert.deepEqual(alias.content, [{ type: "text", text: '{"suggestion":null}' }]);
    const missing = await client.callTool({
      name: "suggest_powershell_parameter",
      arguments: { command: "Get-SFMissing", parameter: "VolmID" },
    });
    assert.equal(missing.isError, true);
  } finally {
    if (originalPath === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = originalPath;
    await client.close();
    await server.close();
  }
});
