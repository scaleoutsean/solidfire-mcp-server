import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";

import {
  apiCatalog,
  findCatalogEntries,
  searchCatalog,
} from "./catalog.js";

const toolText = (value: unknown, pretty = true) => ({
  content: [
    {
      type: "text" as const,
      text: pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value),
    },
  ],
});

export function registerDocumentationTools(server: McpServer): void {
  server.registerTool(
    "search_api_methods",
    {
      title: "Search SolidFire API methods",
      description:
        "Search the bundled NetApp SolidFire Element OS 12.7 Postman catalog.",
      inputSchema: {
        query: z.string().min(1).max(128),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => toolText(searchCatalog(query, limit)),
  );

  server.registerTool(
    "get_api_catalog",
    {
      title: "Get SolidFire API catalog",
      description:
        "Return the complete method summary from the bundled Element OS 12.7 catalog.",
      annotations: { readOnlyHint: true },
    },
    async () => toolText(apiCatalog(), false),
  );

  server.registerTool(
    "get_api_method",
    {
      title: "Get SolidFire API method",
      description:
        "Return all bundled Postman variants for an exact API method name.",
      inputSchema: {
        method: z.string().min(1).max(128),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ method }) =>
      toolText({
        method,
        entries: findCatalogEntries(method),
      }),
  );

  server.registerTool(
    "get_request_example",
    {
      title: "Get SolidFire request example",
      description:
        "Return Postman request examples for an exact method. Some source placeholders may not form strict JSON.",
      inputSchema: {
        method: z.string().min(1).max(128),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ method }) =>
      toolText(
        findCatalogEntries(method).map((entry) => ({
          method: entry.name,
          category: entry.category,
          label: entry.label,
          requestExample: entry.requestExample,
        })),
      ),
  );
}

export function createDocumentationServer(): McpServer {
  const server = new McpServer({
    name: "solidfire-documentation",
    version: "1.3.0",
  });
  registerDocumentationTools(server);
  return server;
}
