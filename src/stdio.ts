#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { registerBulkBackupTools } from "./bulk-volume.js";
import { loadSolidFireConfig } from "./config.js";
import { registerDocumentationTools } from "./documentation.js";
import { registerOptionalInfluxTools } from "./influx-history.js";
import { registerSolidFireTools } from "./operations.js";
import { registerPowerShellMatcher } from "./powershell-matcher.js";
import { SolidFireClient } from "./solidfire-client.js";
import { registerVolumeWorkspaceTools } from "./volume-workspaces.js";

export function createLocalServer(): McpServer {
  const server = new McpServer({
    name: "solidfire-mcp",
    version: "1.4.0",
  });
  let client: SolidFireClient | undefined;

  registerDocumentationTools(server);
  registerPowerShellMatcher(server);
  const clientFactory = () => {
    if (!client) {
      const config = loadSolidFireConfig();
      if (!config.rejectUnauthorized) {
        process.stderr.write(
          "solidfire-mcp: WARNING: TLS certificate validation is disabled by SOLIDFIRE_INSECURE_TLS=true.\n",
        );
      }
      client = new SolidFireClient(config);
    }
    return client;
  };
  registerOptionalInfluxTools(server, process.env, clientFactory);
  registerSolidFireTools(server, clientFactory);
  registerBulkBackupTools(server, process.env, clientFactory);
  registerVolumeWorkspaceTools(server, process.env, clientFactory);
  return server;
}

async function main(): Promise<void> {
  const server = createLocalServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Unknown startup error.";
  process.stderr.write(`solidfire-mcp: ${message}\n`);
  process.exitCode = 1;
});
