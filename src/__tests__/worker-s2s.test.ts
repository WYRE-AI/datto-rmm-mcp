import { afterEach, describe, expect, it, vi } from "vitest";
import * as mcpServer from "../mcp-server.js";
import worker, { type Env } from "../worker.js";
import { signHeader, TEST_SECRET } from "./worker-request.js";

const configured = { CONDUIT_S2S_SECRET: `  ${TEST_SECRET}  ` };
const origin = "https://app.example.org";
const allowlist = { CORS_ALLOWED_ORIGINS: `https://other.example.org, ${origin}, *` };
const acao = "Access-Control-Allow-Origin";

function post(env: Env, signature?: string, headers: Record<string, string> = {}) {
  return worker.fetch(
    new Request("https://worker.local/mcp", {
      method: "POST",
      headers: {
        Origin: origin,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        ...headers,
        ...(signature && { "X-Gateway-S2S": signature }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
    env
  );
}

describe("Worker gateway signing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("refuses an unconfigured Worker before creating the MCP server", async () => {
    const create = vi.spyOn(mcpServer, "createMcpServer");
    const res = await post({});
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: expect.stringContaining("CONDUIT_S2S_SECRET") });
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["GET", "DELETE"])("checks S2S before handling %s /mcp", async (method) => {
    const request = () => new Request("https://worker.local/mcp", { method });
    expect((await worker.fetch(request(), {})).status).toBe(503);
    expect((await worker.fetch(request(), configured)).status).toBe(401);
  });

  it("allows an empty secret only with the local development flag", async () => {
    expect((await post({ MCP_ALLOW_INSECURE_DEV: "1" })).status).toBe(200);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: "true", CONDUIT_S2S_SECRET: " " })).status).toBe(503);
    expect((await post({ MCP_ALLOW_INSECURE_DEV: "1", CONDUIT_S2S_SECRET: " ChangeMe " })).status).toBe(503);
  });

  it.each([undefined, "1"])("rejects a 31-character secret with dev flag %s", async (MCP_ALLOW_INSECURE_DEV) => {
    const secret = "a".repeat(31);
    const env = { CONDUIT_S2S_SECRET: secret, MCP_ALLOW_INSECURE_DEV };
    expect((await post(env, signHeader(secret))).status).toBe(503);
  });

  it.each([undefined, "", "env"])("serves a signed request with a 32-character secret and AUTH_MODE=%s", async (AUTH_MODE) => {
    const secret = "a".repeat(32);
    expect((await post({ CONDUIT_S2S_SECRET: secret, AUTH_MODE }, signHeader(secret))).status).toBe(200);
  });

  it("rejects an unknown AUTH_MODE only after checking S2S", async () => {
    const AUTH_MODE = "gatway";
    expect((await post({ AUTH_MODE })).status).toBe(503);
    const env = { ...configured, AUTH_MODE };
    expect((await post(env)).status).toBe(401);
    const res = await post(env, signHeader());
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' });
  });

  it.each([undefined, "env", "gateway"])("checks signatures first with AUTH_MODE=%s", async (AUTH_MODE) => {
    const env = { ...configured, AUTH_MODE };
    for (const header of [undefined, signHeader(`wrong-${TEST_SECRET}`), signHeader(TEST_SECRET, 1)]) {
      const res = await post(env, header);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({
        error: "Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.",
      });
    }
  });

  it("requires a gateway signature even with both Datto headers present", async () => {
    const env = { ...configured, AUTH_MODE: "gateway" };
    const headers = { "X-Datto-API-Key": "test-key", "X-Datto-API-Secret": "test-secret" };
    expect((await post(env, undefined, headers)).status).toBe(401);
    expect((await post(env, signHeader(), headers)).status).toBe(200);
  });

  it("enforces a configured secret even in local development", async () => {
    expect((await post({ ...configured, MCP_ALLOW_INSECURE_DEV: "1" })).status).toBe(401);
    expect((await post(configured, signHeader())).status).toBe(200);
  });
});

describe("Worker CORS", () => {
  it.each([false, true])("applies the origin policy across routes with allowlist=%s", async (listed) => {
    const env = listed ? allowlist : {};
    const request = (path: string, method = "GET") =>
      worker.fetch(new Request(`https://worker.local${path}`, { method, headers: { Origin: origin } }), env);
    const responses = [
      await request("/health"),
      await request("/healthz"),
      await request("/mcp", "OPTIONS"),
      await post({ ...env, ...configured }, signHeader()),
      await post({ ...env, ...configured }),
      await post(env),
      await request("/missing"),
    ];
    expect(responses.map((res) => res.status)).toEqual([200, 200, 204, 200, 401, 503, 404]);
    for (const res of responses) {
      expect(res.headers.get(acao)).toBe(listed ? origin : null);
      if (listed) expect(res.headers.get("Vary")).toBe("Origin");
    }
  });

  it("varies by Origin even when the request omits Origin", async () => {
    const res = await worker.fetch(new Request("https://worker.local/health"), allowlist);
    expect(res.headers.get(acao)).toBeNull();
    expect(res.headers.get("Vary")).toBe("Origin");
  });

  it.each(["*", `${origin}.other.org`])("does not echo %s", async (value) => {
    const res = await post(allowlist, undefined, { Origin: value });
    expect(res.headers.get("Vary")).toBe("Origin");
    expect(res.headers.get(acao)).toBeNull();
  });
});
