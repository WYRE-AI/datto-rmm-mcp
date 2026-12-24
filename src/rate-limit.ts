/**
 * Datto RMM rate-limit reporting.
 *
 * Datto RMM allows 600 reads and 100 writes per rolling 60 s, answers 429
 * above that, and blocks the source IP with a 403 (about 5 minutes) when
 * requests continue after a 429. So a 429 is never retried here: the call
 * fails at once with "HTTP 429" and "Try again in N s.", which tells the
 * caller (and any rate-limit monitor reading tool errors) how long to wait.
 *
 * A 403 is a rate limit when it is Datto's IP block: either its body says so
 * ("rate limit" or "too many requests"; "blocked" alone is not enough, since a
 * permissions error can say that too), or it arrives while this process is in
 * the cooldown that follows a 429 or a confirmed block. Only a 429 or a
 * confirmed block starts or renews that cooldown. Any other 403 (a permissions
 * error) stays an ordinary error.
 */

/** Wait reported for a 429 without Retry-After (Datto's window is 60 s). */
export const RATE_LIMIT_WAIT_SECONDS = 60;

/** Datto's IP block after continued 429s lasts about 5 minutes. */
export const IP_BLOCK_WAIT_SECONDS = 300;

/** A 429 from a direct (non-SDK) Datto RMM call. */
export class DattoRateLimitedError extends Error {
  readonly statusCode = 429;

  constructor(
    readonly path: string,
    readonly retryAfterSeconds: number
  ) {
    super(rateLimitMessage(retryAfterSeconds, path));
    this.name = "DattoRateLimitedError";
  }
}

/**
 * Datto blocked this IP after rate-limit violations (HTTP 403), seen on a
 * direct (non-SDK) call. `presumed` is true for a bare 403 taken to be the
 * block only because it arrived during the cooldown: it is still reported as
 * a rate limit, but it never renews the cooldown.
 */
export class DattoIpBlockedError extends Error {
  readonly statusCode = 403;
  readonly cooldownMs: number;

  constructor(
    path: string,
    seconds: number = IP_BLOCK_WAIT_SECONDS,
    readonly presumed: boolean = false
  ) {
    super(
      "Datto RMM blocked this IP after rate-limit violations (HTTP 403 Forbidden). Not retried. " +
        `Try again in ${seconds} s. Detail: ${path}`
    );
    // Same name as the SDK's error, so both are recognised the same way.
    this.name = "DattoRmmIpBlockedError";
    this.cooldownMs = seconds * 1000;
  }
}

function rateLimitMessage(retryAfterSeconds: number, detail?: string): string {
  return (
    "Datto RMM rate-limited the request (HTTP 429 Too Many Requests). Not retried: continuing after a 429 " +
    `gets this IP blocked (HTTP 403). Try again in ${retryAfterSeconds} s.` +
    (detail ? ` Detail: ${detail}` : "")
  );
}

// Until when (epoch ms) a 403 without a telling body is taken to be the IP
// block. Process-wide, because Datto blocks the source IP, not a credential.
let ipBlockSuspectedUntil = 0;

/**
 * Records a 429 or a confirmed IP block. For the next `seconds` (default: the
 * 60 s rate window plus the 5-minute block) a bare 403 is reported as the IP
 * block instead of a permissions error. A 403 that is only presumed to be the
 * block does not extend the window.
 */
export function noteRateLimited(
  seconds: number = RATE_LIMIT_WAIT_SECONDS + IP_BLOCK_WAIT_SECONDS,
  now: number = Date.now()
): void {
  ipBlockSuspectedUntil = Math.max(ipBlockSuspectedUntil, now + seconds * 1000);
}

/** True while a bare 403 is presumed to be the IP block (see noteRateLimited). */
export function ipBlockSuspected(now: number = Date.now()): boolean {
  return now < ipBlockSuspectedUntil;
}


/** Clears the cooldown state (for tests). */
export function resetRateLimitState(): void {
  ipBlockSuspectedUntil = 0;
}

/**
 * True when a 403 body or message reads as Datto's rate-limit IP block: it
 * mentions a rate limit or too many requests. "Blocked" alone does not count:
 * a permissions error can say that too, and a confirmed block starts the
 * cooldown in which every bare 403 is reported as the block.
 */
export function looksLikeIpBlock(text: string): boolean {
  return /rate[\s_-]?limit|too many requests/i.test(text);
}

/** Whole seconds from a Retry-After header (seconds or HTTP date), at least 1; undefined if absent, invalid or not a safe integer. */
export function retryAfterSeconds(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    ms = Number(trimmed) * 1000;
  } else {
    if (!/[a-z]/i.test(trimmed)) return undefined;
    const date = Date.parse(trimmed);
    if (Number.isNaN(date)) return undefined;
    ms = date - now;
  }
  const seconds = Math.max(1, Math.ceil(ms / 1000));
  // A value too large to print as a whole number (say 1e+21) is treated as absent.
  return Number.isSafeInteger(seconds) ? seconds : undefined;
}

interface ErrorShape {
  statusCode?: unknown;
  name?: unknown;
  cooldownMs?: unknown;
  presumed?: unknown;
  /** false: already decided not to be a rate limit when the response arrived. */
  rateLimited?: unknown;
  message?: unknown;
  response?: unknown;
}

/** A response body as text (an SDK error may carry it parsed). */
function bodyText(response: unknown): string {
  if (typeof response === "string") return response;
  if (response === undefined || response === null) return "";
  try {
    return JSON.stringify(response) ?? "";
  } catch {
    return "";
  }
}

/**
 * A 429, a block this module confirmed, or a 403 whose text says it is the
 * rate-limit block. A block presumed only from the cooldown is not confirmed,
 * so it can neither start nor renew it.
 */
function isConfirmedRateLimit(e: ErrorShape): boolean {
  if (e.presumed === true) return false;
  if (e.statusCode === 429 || e instanceof DattoIpBlockedError) return true;
  if (e.statusCode !== 403) return false;
  if (e.name === "DattoRmmIpBlockedError") {
    // The SDK names a 403 an IP block when its JSON message merely contains
    // "rate" or "blocked", and its own message always says "rate limit
    // violations". So judge the body Datto sent (or, with none, the message).
    const body = bodyText(e.response);
    return looksLikeIpBlock(body || (typeof e.message === "string" ? e.message : ""));
  }
  // The SDK only spots an IP block in a JSON body; a plain-text one arrives
  // as an ordinary 403 whose message or response carries the wording.
  const message = typeof e.message === "string" ? e.message : "";
  return looksLikeIpBlock(message) || looksLikeIpBlock(bodyText(e.response));
}

/**
 * True for a 429 or an IP block (SDK or direct call), duck-typed so SDK
 * versions needn't match. A bare 403 counts while the cooldown after a 429
 * or a confirmed block is running (see noteRateLimited), and not otherwise;
 * so does an SDK "IP blocked" 403 whose body does not mention a rate limit.
 * A direct call records its decision when the 403 arrives (`rateLimited`). The
 * SDK does not say when its response arrived, so an SDK error is judged when it
 * is delivered.
 */
export function isRateLimitError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const e = error as ErrorShape;
  if (e instanceof DattoIpBlockedError) return true;
  if (e.rateLimited === false) return false;
  return isConfirmedRateLimit(e) || (e.statusCode === 403 && ipBlockSuspected());
}

/**
 * True for a 429 or a confirmed IP block, the only rate limits that may start or extend
 * a backoff shared with other calls. A 403 presumed to be the block only because of the
 * cooldown is a rate limit for the call that saw it (isRateLimitError), but not this.
 */
export function isConfirmedRateLimitError(error: unknown): boolean {
  return typeof error === "object" && error !== null && isConfirmedRateLimit(error as ErrorShape);
}

/**
 * Makes the one rate-limit decision for an error that ends a call now but is
 * reported later, possibly after the cooldown has run out. Returns the error
 * to throw for a rate limit, or undefined for any other error, so the caller
 * uses a single cooldown read both to stop and to classify. A 403 taken to be
 * the block only because of the cooldown becomes a presumed
 * DattoIpBlockedError: still a rate limit when reported, and still unable to
 * renew the cooldown. A confirmed rate limit is returned unchanged.
 */
export function settleRateLimit(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  const e = error as ErrorShape;
  if (e instanceof DattoIpBlockedError) return error;
  // Already judged when the response arrived: a cooldown that started since does not change it.
  if (e.rateLimited === false) return undefined;
  if (isConfirmedRateLimit(e)) return error;
  if (e.statusCode !== 403 || !ipBlockSuspected()) return undefined;
  const detail = typeof e.message === "string" ? e.message : String(error);
  return new DattoIpBlockedError(detail, IP_BLOCK_WAIT_SECONDS, true);
}

/**
 * Tool-error text for any thrown error, plus, for a rate limit, the wait in
 * whole seconds (at least 1). A rate-limit error that does not already say
 * how long to wait (older SDK messages) is reworded so it says "HTTP 429" or
 * "HTTP 403" and "Try again in N s."; `retryAfterSeconds` is always that N,
 * and a stated wait below 1 s is raised to 1 in the text as well.
 */
export function rateLimitDetails(error: unknown): { message: string; retryAfterSeconds?: number } {
  const details = describeRateLimit(error);
  // Every tool reports its errors through here, so a confirmed rate limit seen by one
  // tool reaches every listener (the hardware scans' shared pacer).
  if (details.retryAfterSeconds !== undefined && isConfirmedRateLimit(error as ErrorShape)) {
    for (const listener of [...rateLimitListeners]) listener(details.retryAfterSeconds);
  }
  return details;
}

const rateLimitListeners = new Set<(retryAfterSeconds: number) => void>();

/**
 * Calls `listener` with the wait in seconds whenever a confirmed rate limit (a 429 or a
 * confirmed IP block, not a presumed one) is reported by rateLimitDetails, from any tool.
 * Returns the unsubscribe function.
 */
export function onRateLimited(listener: (retryAfterSeconds: number) => void): () => void {
  rateLimitListeners.add(listener);
  return () => rateLimitListeners.delete(listener);
}

/**
 * Datto's own message for a 403 that is not a rate limit. The SDK names some
 * of these DattoRmmIpBlockedError and its message then always says "rate limit
 * violations", so for that error the body Datto sent is used instead.
 */
function forbiddenDetail(e: ErrorShape, message: string): string {
  if (e.name !== "DattoRmmIpBlockedError") return message;
  const r = e.response;
  if (r && typeof r === "object" && typeof (r as { message?: unknown }).message === "string") {
    return (r as { message: string }).message;
  }
  return bodyText(r) || "Forbidden";
}

function describeRateLimit(error: unknown): { message: string; retryAfterSeconds?: number } {
  const message = error instanceof Error ? error.message : String(error);
  if (!isRateLimitError(error)) {
    // A 403 that is not a rate limit is a permission denial: say so with the
    // vendor's status and message, never with the IP-block wording.
    if (typeof error === "object" && error !== null && (error as ErrorShape).statusCode === 403) {
      const detail = forbiddenDetail(error as ErrorShape, message);
      // Only a status prefix already at the start is kept as is; "HTTP 403"
      // mentioned elsewhere in the vendor text is part of the detail.
      return { message: /^HTTP 403\b/.test(detail) ? detail : `HTTP 403 Forbidden: ${detail}` };
    }
    return { message };
  }
  const e = error as ErrorShape;
  if (isConfirmedRateLimit(e)) noteRateLimited();
  const stated = /(try again in )(\d+)( s)/i.exec(message);
  if (stated) {
    const seconds = Math.max(1, Number(stated[2]));
    return {
      message: message.replace(stated[0], `${stated[1]}${seconds}${stated[3]}`),
      retryAfterSeconds: seconds,
    };
  }
  if (e.statusCode === 429) {
    return { message: rateLimitMessage(RATE_LIMIT_WAIT_SECONDS, message), retryAfterSeconds: RATE_LIMIT_WAIT_SECONDS };
  }
  const seconds =
    typeof e.cooldownMs === "number" && e.cooldownMs > 0 ? Math.ceil(e.cooldownMs / 1000) : IP_BLOCK_WAIT_SECONDS;
  return {
    message:
      `Datto RMM blocked this IP after rate-limit violations (HTTP 403 Forbidden). Try again in ${seconds} s. ` +
      `Detail: ${message}`,
    retryAfterSeconds: seconds,
  };
}

/** Tool-error text for any thrown error (see rateLimitDetails). */
export function describeError(error: unknown): string {
  return rateLimitDetails(error).message;
}
