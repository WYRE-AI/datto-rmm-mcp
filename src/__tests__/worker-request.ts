import { createHmac } from "node:crypto";
import worker, { type Env } from "../worker.js";

export const TEST_SECRET = "worker-test-only-gateway-signing-key";

export function signHeader(secret = TEST_SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const payload = `t=${timestamp}`;
  const hmac = createHmac("sha256", secret).update(payload).digest("hex");
  return `${payload},v1=${hmac}`;
}

export function signedWorkerFetch(request: Request, env: Env) {
  request.headers.set("X-Gateway-S2S", signHeader());
  return worker.fetch(request, { ...env, CONDUIT_S2S_SECRET: TEST_SECRET });
}
