/**
 * The access-token cache must only serve a token to the same full credential
 * pair: in gateway mode the caller supplies both the API key and the secret,
 * so a request with the right key and a wrong secret must not get the cached
 * token. All values are made up.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { dattoApiGet, forgetAccessToken, getAccessToken } from "../patches.js";

const DATTO_HOST = "https://concord-api.centrastage.net";
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function stub(): { tokenRequests: () => number } {
  let tokens = 0;
  globalThis.fetch = vi.fn(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = url.startsWith(`${DATTO_HOST}/auth/oauth/token`)
      ? (tokens++, { access_token: `token-${tokens}`, token_type: "bearer", expires_in: 3600 })
      : { ok: true };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { tokenRequests: () => tokens };
}

describe("access-token cache", () => {
  it("reuses a token for the same key and secret", async () => {
    const s = stub();
    const creds = { apiKey: "cache-key-1", apiSecretKey: "secret-a", platform: "concord" as const };
    await dattoApiGet(creds, "/v2/x");
    await dattoApiGet(creds, "/v2/x");
    expect(s.tokenRequests()).toBe(1);
  });

  it("does not serve a cached token to the same key with a different secret", async () => {
    const s = stub();
    await dattoApiGet({ apiKey: "cache-key-2", apiSecretKey: "secret-a", platform: "concord" }, "/v2/x");
    await dattoApiGet({ apiKey: "cache-key-2", apiSecretKey: "wrong-secret", platform: "concord" }, "/v2/x");
    expect(s.tokenRequests()).toBe(2);
  });
});

describe("429 response bodies", () => {
  /** A 429 whose body records whether it was cancelled (and never ends on its own). */
  function tooMany(onCancel: () => void): Response {
    return new Response(new ReadableStream<Uint8Array>({ start() {}, cancel: onCancel }), {
      status: 429,
      headers: { "Retry-After": "20" },
    });
  }

  it("cancels the body of a 429 on a direct GET", async () => {
    let cancelled = false;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
        return new Response(JSON.stringify({ access_token: "t", token_type: "bearer", expires_in: 3600 }), { status: 200 });
      }
      return tooMany(() => {
        cancelled = true;
      });
    }) as typeof fetch;
    await expect(dattoApiGet({ apiKey: "body-key-1", apiSecretKey: "s", platform: "concord" }, "/v2/x")).rejects.toThrow(/429/);
    await new Promise((r) => setTimeout(r, 0));
    expect(cancelled).toBe(true);
  });

  it("cancels the body of a 429 on the token exchange", async () => {
    let cancelled = false;
    globalThis.fetch = vi.fn(async () =>
      tooMany(() => {
        cancelled = true;
      })
    ) as typeof fetch;
    await expect(dattoApiGet({ apiKey: "body-key-2", apiSecretKey: "s", platform: "concord" }, "/v2/x")).rejects.toThrow(/429/);
    await new Promise((r) => setTimeout(r, 0));
    expect(cancelled).toBe(true);
  });
});

describe("dattoApiGet beforeSend", () => {
  it("is checked before each token request and each send, including the retry after a 401", async () => {
    let apiCalls = 0;
    let tokens = 0;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
        tokens++;
        return new Response(JSON.stringify({ access_token: `t-${tokens}`, token_type: "bearer", expires_in: 3600 }), { status: 200 });
      }
      apiCalls++;
      return new Response("{}", { status: apiCalls === 1 ? 401 : 200 });
    }) as typeof fetch;
    const stages: (string | undefined)[] = [];
    await dattoApiGet({ apiKey: "stage-key", apiSecretKey: "stage-secret", platform: "concord" }, "/v2/x", (stage) => {
      stages.push(stage);
    });
    expect(stages).toEqual(["auth", undefined, "auth", undefined]);
    expect(apiCalls).toBe(2);
  });

  it("requests no new token for a 401 that answers after the call was cancelled", async () => {
    let apiCalls = 0;
    let tokens = 0;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
        tokens++;
        return new Response(JSON.stringify({ access_token: `t-${tokens}`, token_type: "bearer", expires_in: 3600 }), { status: 200 });
      }
      apiCalls++;
      return new Response("{}", { status: apiCalls === 1 ? 401 : 200 });
    }) as typeof fetch;
    let cancelled = false;
    const beforeSend = (stage?: "auth") => {
      if (cancelled) throw new Error("backoff started");
      if (stage === undefined) cancelled = true; // the call is cancelled while its first request is in flight
    };
    await expect(
      dattoApiGet({ apiKey: "guard-key", apiSecretKey: "guard-secret", platform: "concord" }, "/v2/x", beforeSend)
    ).rejects.toThrow(/backoff started/);
    expect(apiCalls).toBe(1); // the 401 retry was not sent
    expect(tokens).toBe(1); // and no fresh token was requested for it
  });

  it("drops a rejected token only if the cache still holds it", async () => {
    const creds = { apiKey: "evict-key", apiSecretKey: "evict-secret", platform: "concord" as const };
    let tokens = 0;
    globalThis.fetch = vi.fn(async () => {
      tokens++;
      return new Response(JSON.stringify({ access_token: `t-${tokens}`, token_type: "bearer", expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;
    const first = await getAccessToken(creds);
    forgetAccessToken(creds, first);
    const refreshed = await getAccessToken(creds);
    expect(refreshed).not.toBe(first);
    // A late 401 for the old token must not discard the refreshed one.
    forgetAccessToken(creds, first);
    expect(await getAccessToken(creds)).toBe(refreshed);
    expect(tokens).toBe(2);
  });

  it("stops the first request when the check fails after authentication", async () => {
    let apiCalls = 0;
    let tokens = 0;
    globalThis.fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith(`${DATTO_HOST}/auth/oauth/token`)) {
        tokens++;
        return new Response(JSON.stringify({ access_token: "t", token_type: "bearer", expires_in: 3600 }), { status: 200 });
      }
      apiCalls++;
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await expect(
      dattoApiGet({ apiKey: "guard-key-2", apiSecretKey: "s", platform: "concord" }, "/v2/x", (stage) => {
        // Passes before the token request, fails before the API request.
        if (stage !== "auth") throw new Error("deadline");
      })
    ).rejects.toThrow(/deadline/);
    expect(tokens).toBe(1);
    expect(apiCalls).toBe(0);
  });
});
