import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import { SolidFireClient } from "./solidfire-client.js";
import { registerQoSTools } from "./qos-analysis.js";

const toolResult = (result: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
});

function toolError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error("Unexpected SolidFire tool error.");
}

export function registerSolidFireTools(
  server: McpServer,
  clientFactory: () => SolidFireClient,
): void {
  registerQoSTools(server, clientFactory);
  const call = async <T>(
    method:
      | "GetClusterStructure"
      | "GetAPI"
      | "ListSchedules"
      | "GetLimits",
  ): Promise<T> => {
    try {
      return await clientFactory().call<T>(method);
    } catch (error) {
      throw toolError(error);
    }
  };

  server.registerTool(
    "get_cluster_structure",
    {
      title: "Get SolidFire cluster structure",
      description:
        "Return the read-only SolidFire cluster structure, with sensitive credential fields redacted.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => toolResult(await call("GetClusterStructure")),
  );

  server.registerTool(
    "test_connect_svip",
    {
      title: "Test SolidFire SVIP connectivity",
      description:
        "Run TestConnectSvip through a configured per-node SolidFire API endpoint.",
      inputSchema: {
        svip: z.string().min(1).max(255).optional(),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ svip }) =>
      toolResult(
        await clientFactory().call(
          "TestConnectSvip",
          svip ? { svip } : {},
        ),
      ),
  );

  server.registerTool(
    "get_api",
    {
      title: "Get live SolidFire API catalog",
      description:
        "Query the live cluster API for supported methods and versions.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => toolResult(await call("GetAPI")),
  );

  server.registerTool(
    "list_schedules",
    {
      title: "List SolidFire schedules",
      description:
        "Return configured schedules. An empty schedule list is a successful result.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => toolResult(await call("ListSchedules")),
  );

  server.registerTool(
    "get_limits",
    {
      title: "Get SolidFire limits",
      description: "Return the configured Element OS capacity and name limits.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => toolResult(await call("GetLimits")),
  );
}
