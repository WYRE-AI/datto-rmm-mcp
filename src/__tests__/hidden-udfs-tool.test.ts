/**
 * DATTO_HIDDEN_UDFS through the real tools/call path (Worker entrypoint), with only the
 * Datto RMM host stubbed: no tool result, error text included, may show the value of a listed
 * UDF where the result names that UDF.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import worker from "../worker.js";
import { redactToolResult } from "../udf-redact.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const ENV = { DATTO_API_KEY: "test-key", DATTO_API_SECRET: "test-secret" };
const SITE = "00000000-0000-4000-8000-0000000000a1";
const DEVICE = "00000000-0000-4000-8000-0000000000d1";
const ALERT = "00000000-0000-4000-8000-0000000000e1";
const JOB = "00000000-0000-4000-8000-0000000000f1";
const SECRET = "example-secret-value";
const realFetch = globalThis.fetch;

/** A device as the API returns it, with a value in udf3 (listed) and udf5 (not listed). */
const device = {
  uid: DEVICE,
  hostname: "WS-01",
  siteUid: SITE,
  siteName: "Example Site",
  online: true,
  udf: { udf1: null, udf3: SECRET, udf5: "visible-value" },
};

beforeEach(() => {
  vi.stubEnv("DATTO_HIDDEN_UDFS", "3");
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.unstubAllEnvs();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubDatto() {
  globalThis.fetch = vi.fn(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
      return json({ access_token: "fake-token", token_type: "bearer", expires_in: 3600 });
    }
    if (url.startsWith(`${DATTO_HOST}/api/v2/account/devices`) || url.startsWith(`${DATTO_HOST}/api/v2/site/${SITE}/devices`)) {
      return json({ pageDetails: { count: 1, nextPageUrl: null }, devices: [device] });
    }
    if (url === `${DATTO_HOST}/api/v2/device/${DEVICE}`) return json(device);
    if (url === `${DATTO_HOST}/api/v2/audit/device/${DEVICE}`) {
      return json({ systemInfo: { manufacturer: "Example" }, device });
    }
    if (url === `${DATTO_HOST}/api/v2/alert/${ALERT}`) {
      return json({ alertUid: ALERT, priority: "High", diagnostics: `udf3=${SECRET}`, message: `Check failed for ${SECRET}`, device });
    }
    if (url === `${DATTO_HOST}/api/v2/alert/${ALERT}/resolve`) return json({ resolved: true, device });
    if (url.startsWith(`${DATTO_HOST}/api/v2/job/${JOB}/results/${DEVICE}/stdout`)) {
      return json([{ componentUid: "c1", componentName: "Example", stdData: `start\nUDF3 = ${SECRET} with spaces\nudf5=visible-value\nudf30=other-value` }]);
    }
    if (url === `${DATTO_HOST}/api/v2/site/${SITE}`) return json({ message: `rejected {"udf3":"${SECRET}"}` }, 400);
    throw new Error(`Unstubbed fetch in test: GET ${url}`);
  }) as typeof fetch;
}

/** The whole tools/call result as sent to the caller. */
async function rawCall(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown }> {
  const res = await worker.fetch(
    new Request("http://worker.local/mcp", {
      method: "POST",
      headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    ENV
  );
  const body = (await res.json()) as { error?: unknown; result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown } };
  expect(body.error).toBeUndefined();
  if (!body.result) throw new Error("The response holds no tool result");
  return body.result;
}

async function toolText(name: string, args: Record<string, unknown>): Promise<string> {
  const result = await rawCall(name, args);
  expect(result.isError).toBeFalsy();
  return result.content?.map((c) => c.text ?? "").join("\n") ?? "";
}

describe("DATTO_HIDDEN_UDFS in tool results", () => {
  it.each([
    ["datto_list_devices", { siteUid: SITE }],
    ["datto_get_device", { deviceUid: DEVICE }],
    ["datto_get_device_audit", { deviceUid: DEVICE }],
  ])("%s shows a listed UDF as [hidden] and leaves the others", async (name, args) => {
    stubDatto();
    const text = await toolText(name, args);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('"udf3": "[hidden]"');
    expect(text).toContain('"udf5": "visible-value"');
  });

  it("datto_find_device never shows a listed UDF", async () => {
    stubDatto();
    const text = await toolText("datto_find_device", { hostname: "WS-01" });
    expect(text).toContain('"hostname": "WS-01"');
    expect(text).not.toContain(SECRET);
  });

  it("an alert: structured content, card and summary, including the value repeated in its message", async () => {
    stubDatto();
    const result = await rawCall("datto_get_alert", { alertUid: ALERT });
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(result.structuredContent).toMatchObject({ device: { udf: { udf1: null, udf3: "[hidden]", udf5: "visible-value" } } });
  });

  it("a resolved alert's response", async () => {
    stubDatto();
    const result = await rawCall("datto_resolve_alert", { alertUid: ALERT });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("job output that names the UDF, to the end of its line only", async () => {
    stubDatto();
    const text = await toolText("datto_get_job_stdout", { jobUid: JOB, deviceUid: DEVICE });
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("with spaces");
    expect(text).toContain("udf5=visible-value");
    expect(text).toContain("udf30=other-value"); // udf3 does not match udf30
  });

  it("vendor error text", async () => {
    stubDatto();
    const result = await rawCall("datto_get_site", { siteUid: SITE });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it.each(["3,abc", "0", "301", "3 4 udf", "3,-4"])("an invalid setting (%s) stops every tool before any request", async (setting) => {
    vi.stubEnv("DATTO_HIDDEN_UDFS", setting);
    stubDatto();
    const result = await rawCall("datto_get_device", { deviceUid: DEVICE });
    expect(result.isError).toBe(true);
    expect(result.content?.[0].text).toMatch(/DATTO_HIDDEN_UDFS is not valid: entry \d/);
    expect(result.content?.[0].text).not.toContain("abc");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("unset: results are unchanged", async () => {
    vi.stubEnv("DATTO_HIDDEN_UDFS", "");
    stubDatto();
    expect(await toolText("datto_get_device", { deviceUid: DEVICE })).toContain(SECRET);
  });
});

describe("redactToolResult", () => {
  const keys = new Set(["udf3"]);
  const text = (t: string) => redactToolResult({ content: [{ type: "text", text: t }] }, keys).content?.[0].text;

  it("keeps text with nothing to hide exactly as it was", () => {
    for (const t of ['{"a":1,\n"udf3":null}', '{"udf3":""}', "plain", '["udf3"]', "udf3 is a hidden UDF"]) expect(text(t)).toBe(t);
  });
  it("hides quoted, escaped and unquoted values in free text", () => {
    for (const t of ['x "udf3": "a b" y', "udf3='a b'", 'body {\\"udf3\\":\\"a b\\"}', "UDF03: a b"]) {
      expect(text(t)).toContain("[hidden]");
      expect(text(t)).not.toContain("a b");
    }
  });
  it("hides a quoted value whole when it holds a quote, and keeps what follows it", () => {
    for (const t of ["udf3='pa\\'secret'", "udf3='pa''secret'", 'udf3="pa\\"secret"', 'udf3="pa""secret"', "udf3='pa'secret"]) {
      expect(text(`${t}\nnext`)).not.toContain("secret");
      expect(text(`${t}\nnext`)).toContain("next");
    }
    expect(text("udf3='a b', udf5=kept")).toBe("udf3=[hidden], udf5=kept");
  });
  it("treats only a whole null as empty, and still searches the rest of the line", () => {
    for (const t of ["udf3=null-secret", "udf3=null secret", "udf3: null, secret", "udf3=nullsecret", '{"udf3":null,"udf03":"secret", cut']) {
      expect(text(t)).not.toContain("secret");
    }
    for (const t of ["udf3=null", "udf3: null\nnext line", '{"udf3":null,"a":"kept", cut', '{"udf3":null} done']) expect(text(t)).toBe(t);
  });
  it("does not search for very short values elsewhere", () => {
    expect(text('{"udf3":"1","count":"11"}')).toBe(JSON.stringify({ udf3: "[hidden]", count: "11" }, null, 2));
  });
});
