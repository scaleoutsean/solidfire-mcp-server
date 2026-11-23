import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { createDocumentationServer } from "./documentation.js";

const MAX_REQUEST_BODY_SIZE = 32_768;
const MAX_RESPONSE_BODY_SIZE = 32_768;

interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface WorkerEnvironment {
  CLIENT_LIMITER?: RateLimitBinding;
  START_LIMITER?: RateLimitBinding;
  SESSION_LIMITER?: RateLimitBinding;
}

function errorResponse(status: number, message: string): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
    {
      status,
      headers: { "Content-Type": "application/json" },
    },
  );
}

async function isInitialization(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  const contentLength = Number(request.headers.get("content-length"));
  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_REQUEST_BODY_SIZE
  ) {
    return false;
  }
  try {
    const body = (await request.clone().json()) as { method?: unknown };
    return body.method === "initialize";
  } catch {
    return false;
  }
}

async function allowedByRateLimits(
  request: Request,
  environment: WorkerEnvironment,
): Promise<boolean> {
  const client =
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown";

  const checks: Promise<{ success: boolean }>[] = [];
  if (environment.CLIENT_LIMITER) {
    checks.push(environment.CLIENT_LIMITER.limit({ key: client }));
  }
  if (await isInitialization(request)) {
    if (environment.START_LIMITER) {
      checks.push(environment.START_LIMITER.limit({ key: client }));
    }
  } else if (
    request.headers.get("mcp-session-id") &&
    environment.SESSION_LIMITER
  ) {
    checks.push(
      environment.SESSION_LIMITER.limit({
        key: `${client}:${request.headers.get("mcp-session-id")}`,
      }),
    );
  }

  return (await Promise.all(checks)).every((result) => result.success);
}

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set(
    "Access-Control-Allow-Headers",
    "Content-Type, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
  );
  headers.set(
    "Access-Control-Allow-Methods",
    "GET, POST, DELETE, OPTIONS",
  );
  headers.set(
    "Access-Control-Expose-Headers",
    "Mcp-Session-Id, Mcp-Protocol-Version",
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function boundedResponse(response: Response): Promise<Response> {
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_RESPONSE_BODY_SIZE) {
    return withCors(
      errorResponse(500, "MCP response exceeded the configured size limit."),
    );
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export default {
  async fetch(
    request: Request,
    environment: WorkerEnvironment,
  ): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return withCors(new Response("Not Found", { status: 404 }));
    }
    if (request.method === "OPTIONS") {
      return withCors(new Response(null, { status: 204 }));
    }
    if (!(await allowedByRateLimits(request, environment))) {
      return withCors(errorResponse(429, "Rate limit exceeded."));
    }
    const contentLength = Number(request.headers.get("content-length"));
    if (
      Number.isFinite(contentLength) &&
      contentLength > MAX_REQUEST_BODY_SIZE
    ) {
      return withCors(errorResponse(413, "Request body too large."));
    }

    const server = createDocumentationServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      maxRequestBodySize: MAX_REQUEST_BODY_SIZE,
    });

    try {
      await server.connect(transport);
      return withCors(await boundedResponse(await transport.handleRequest(request)));
    } catch (error) {
      console.error("MCP request failed.", error);
      return withCors(errorResponse(500, "Internal server error."));
    } finally {
      await transport.close();
      await server.close();
    }
  },
};
