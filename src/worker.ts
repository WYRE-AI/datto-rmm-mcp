/**
 * Cloudflare Workers entry point for the Datto RMM MCP Server.
 *
 * Serves the full MCP server over the Streamable HTTP transport using the SDK's
 * Web Standard transport (Request/Response), which runs natively on Workers.
 * It reuses the exact same `createMcpServer()` factory as the stdio / Node HTTP
 * entrypoints (see `mcp-server.ts`), so there is no second tool implementation
 * to maintain.
 *
 * Every /mcp request except OPTIONS requires X-Gateway-S2S signed with
 * CONDUIT_S2S_SECRET in both modes. For local development only, setting
 * MCP_ALLOW_INSECURE_DEV=1 permits an empty secret. Placeholders are rejected.
 *
 * Datto credentials are resolved per request by mode:
 * 1. Gateway headers (when AUTH_MODE=gateway):
 *    - X-Datto-API-Key    -> apiKey
 *    - X-Datto-API-Secret -> apiSecretKey
 *    - X-Datto-Platform   -> platform (optional; defaults to concord)
 * 2. Worker secrets / vars (env mode):
 *    - DATTO_API_KEY (or X_API_KEY)
 *    - DATTO_API_SECRET (or X_API_SECRET)
 *    - DATTO_PLATFORM (optional)
 *
 * In env mode, `tools/list` and `initialize` work without Datto credentials.
 * Gateway mode requires Datto headers on every signed /mcp request.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  createMcpServer,
  resolveGatewayCredentials,
  resolvePlatform,
  type DattoCredentials,
} from "./mcp-server.js";
import { S2S_HEADER, verifyS2sHeader } from "./s2s-verify.js";
import { runWithServerRef } from "./utils/server-ref.js";

export interface Env {
  DATTO_API_KEY?: string;
  X_API_KEY?: string;
  DATTO_API_SECRET?: string;
  X_API_SECRET?: string;
  DATTO_PLATFORM?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

const KNOWN_PLACEHOLDER_SECRETS = new Set([
  "replace-with-a-real-secret",
  "your-s2s-secret",
  "your-secret",
  "changeme",
  "change-me",
  "placeholder",
  "secret",
  "example",
  "replace-me",
  "s2s-secret",
]);

const MIN_S2S_SECRET_LENGTH = 32;

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Datto-API-Key, X-Datto-API-Secret, X-Datto-Platform",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function withCors(res: Response, request: Request, env: Env): Response {
  const headers = new Headers(res.headers);
  headers.delete("Access-Control-Allow-Origin");
  const allowedOrigins = env.CORS_ALLOWED_ORIGINS;
  if (allowedOrigins && !headers.get("Vary")?.split(",").some((v) => v.trim().toLowerCase() === "origin")) {
    headers.append("Vary", "Origin");
  }
  const origin = request.headers.get("Origin");
  if (
    origin &&
    origin !== "*" &&
    allowedOrigins?.split(",").some((entry) => entry.trim() === origin)
  ) {
    headers.set("Access-Control-Allow-Origin", origin);
    for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Build credentials from Worker env bindings (env mode). Returns undefined
 * when the required vars are absent (tools/list still works; tools/call errors).
 */
function credentialsFromEnv(env: Env): DattoCredentials | undefined {
  const apiKey = env.DATTO_API_KEY || env.X_API_KEY;
  const apiSecretKey = env.DATTO_API_SECRET || env.X_API_SECRET;
  if (!apiKey || !apiSecretKey) {
    return undefined;
  }
  return {
    apiKey,
    apiSecretKey,
    platform: resolvePlatform(env.DATTO_PLATFORM),
  };
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);

  // CORS preflight
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204 });
  }

  // Open liveness probes.
  if (url.pathname === "/health" || url.pathname === "/healthz") {
    return json({ status: "ok" });
  }

  if (url.pathname === "/mcp") {
    const secret = env.CONDUIT_S2S_SECRET?.trim();
    if (!secret) {
      if (env.MCP_ALLOW_INSECURE_DEV !== "1") {
        return json({ error: "CONDUIT_S2S_SECRET is not configured." }, 503);
      }
    } else if (
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) || secret.length < MIN_S2S_SECRET_LENGTH
    ) {
      return json(
        { error: `CONDUIT_S2S_SECRET must be a non-placeholder secret of at least ${MIN_S2S_SECRET_LENGTH} characters.` },
        503
      );
    } else if (!verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
      return json(
        {
          error: "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
        },
        401
      );
    }

    const authMode = env.AUTH_MODE || "env";
    if (authMode !== "env" && authMode !== "gateway") {
      return json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, 400);
    }
    const isGatewayMode = authMode === "gateway";

    let credOverrides: DattoCredentials | undefined;
    if (isGatewayMode) {
      const { creds, error } = resolveGatewayCredentials(
        (name) => request.headers.get(name) ?? undefined
      );
      if (error) {
        return json(
          {
            error: "Missing credentials",
            message: error,
            required: ["X-Datto-API-Key", "X-Datto-API-Secret"],
            optional: ["X-Datto-Platform"],
          },
          401
        );
      }
      credOverrides = creds;
    } else {
      credOverrides = credentialsFromEnv(env);
    }

    // Fresh server + transport per request (stateless). The server is
    // bound to the per-request async context (not a module-level global)
    // so elicitation helpers resolve *this* request's server even after
    // await gaps, and never a concurrent request's — see
    // utils/server-ref.ts.
    // Gateway-supplied end-user identity, used to attribute created jobs to
    // the person rather than to the shared API account. Only trusted in
    // gateway mode: without a gateway in front, this header is whatever the
    // caller chose to send.
    const callerUpn = isGatewayMode
      ? request.headers.get("X-Mcp-User-Upn") ?? undefined
      : undefined;

    const server = createMcpServer(credOverrides, { callerUpn });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    return runWithServerRef(server, async () => {
      await server.connect(transport);

      try {
        return await transport.handleRequest(request);
      } finally {
        await transport.close();
        await server.close();
      }
    });
  }

  return json({ error: "Not found", endpoints: ["/mcp", "/health"] }, 404);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};
