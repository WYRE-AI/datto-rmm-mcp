/**
 * Hardware summary (manufacturer, model, serial number) for the devices in one site.
 *
 * Datto RMM's device list and device details do not carry the manufacturer or model; only
 * each device's audit does (GET /v2/audit/device/{uid}, or the printer and ESXi host audit
 * routes for those device classes). So a question like "which devices at this site are HP"
 * or "which have no manufacturer" needs one audit call per device.
 * This does those calls for one site, sequentially and paced, so it stays well inside
 * Datto's API rate limit (600 reads a minute per account, shared by everything using the
 * account) and inside a caller's time limit:
 *
 * - one request at a time, `gapMs` apart (default 300 ms, about 200 a minute). The spacing
 *   is applied to each HTTP request as it is sent (after authentication, and again for a
 *   retry after a 401), and shared by every call in this process, so concurrent calls
 *   together stay at that rate;
 * - it stops after `budgetMs` and returns what it has with `nextOffset`, so the caller can
 *   continue from there. The budget also bounds a request that is still pending: a slow
 *   audit is abandoned at the deadline and that device is the one to continue from. The default (20 s) suits MCP clients and gateways that time out a
 *   tool call well under a minute; set DATTO_SITE_HARDWARE_BUDGET_MS to change it;
 * - at most `pageSize` devices are read per call (default 100, DATTO_SITE_HARDWARE_PAGE_SIZE);
 * - a rate-limit error stops it at once (never retried: Datto blocks the source IP when
 *   requests continue after a 429) and is reported with how long to wait;
 * - any other error on one device is reported on that device and the rest carry on.
 *
 * Devices are sorted by hostname, then device UID, so `offset` / `nextOffset` page through a
 * stable order even when hostnames repeat. Each result carries a `listVersion` of the device
 * list; a continuation that passes it back is refused when the list has changed since (a
 * device added, removed, moved, or renamed so it changes position), because the offset would
 * then skip or repeat devices.
 */

import { createHash } from "node:crypto";
import { rateLimitDetails, isConfirmedRateLimitError, onRateLimited, settleRateLimit } from "./rate-limit.js";

/** Devices read per call when the caller does not pass `max` (never more than the page size). */
export const DEFAULT_MAX_DEVICES = 50;
export const DEFAULT_GAP_MS = 300;
/** Upper bound on the site's device list we read and sort. */
export const SITE_DEVICE_LIST_LIMIT = 5000;

/** Time budget per call. Override with DATTO_SITE_HARDWARE_BUDGET_MS. */
export const DEFAULT_BUDGET_MS = 20_000;
export const MIN_BUDGET_MS = 1_000;
export const MAX_BUDGET_MS = 300_000;

/** Most devices read per call. Override with DATTO_SITE_HARDWARE_PAGE_SIZE. */
export const DEFAULT_PAGE_SIZE = 100;
/** Datto RMM's API returns at most 250 items per page, so the page size is clamped to it. */
export const MAX_PAGE_SIZE = 250;

/**
 * Thrown by the `beforeSend` permit handed to listDevices / audit when a request must
 * not go out: the call's time budget is spent, or a rate-limit backoff is running.
 */
export class RequestCancelled extends Error {
  constructor(readonly reason: "deadline" | "backoff") {
    super(reason === "deadline" ? "Not sent: the time budget was spent." : "Not sent: a rate-limit backoff is running.");
    this.name = "RequestCancelled";
  }
}

/**
 * Spaces requests `gapMs` apart across every caller that shares it. Datto's limit is per
 * account and its IP block is per source IP, so one pacer serves the whole process.
 */
export class AuditPacer {
  private nextSlot = 0;
  private lastSent = Number.NEGATIVE_INFINITY;
  private backoffUntil = 0;
  private readonly listeners = new Set<() => void>();

  /** Milliseconds a caller asking at `at` would wait for its slot (without taking it). */
  waitFor(at: number): number {
    return Math.max(0, this.nextSlot - at);
  }

  /** Takes the slot at `at + waitFor(at)` and returns the wait. */
  reserve(at: number, gapMs: number): number {
    const wait = this.waitFor(at);
    this.nextSlot = at + wait + gapMs;
    return wait;
  }

  /**
   * Claims the send at `at`: returns 0 and records it as the last send when at least
   * `gapMs` has passed since the previous one, else the milliseconds still to wait (nothing
   * is recorded). Reserved slots alone are not enough: when the event loop stalls, several
   * sleeping callers can wake together, so each one is checked against the send actually
   * made last.
   */
  claimSend(at: number, gapMs: number): number {
    const due = this.lastSent + gapMs;
    if (at < due) return due - at;
    this.lastSent = at;
    if (this.nextSlot < at + gapMs) this.nextSlot = at + gapMs;
    return 0;
  }

  /** Records a rate limit seen by any caller: no request may be sent before `until`. */
  backOff(until: number): void {
    if (until <= this.backoffUntil) return;
    this.backoffUntil = until;
    for (const listener of [...this.listeners]) listener();
  }

  /** Calls `listener` whenever a backoff is recorded; returns the unsubscribe function. */
  onBackOff(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Whole seconds left in a recorded backoff (at least 1), or 0 when none is running. */
  backoffSeconds(at: number): number {
    return at < this.backoffUntil ? Math.max(1, Math.ceil((this.backoffUntil - at) / 1000)) : 0;
  }

  reset(): void {
    this.nextSlot = 0;
    this.lastSent = Number.NEGATIVE_INFINITY;
    this.backoffUntil = 0;
    this.listeners.clear();
  }
}

/** The process-wide pacer used when a call does not pass its own. */
export const sharedAuditPacer = new AuditPacer();

// A rate limit reported by any tool (patches, jobs, the SDK...) backs off the hardware
// scans too: Datto's limit is per account and its IP block per source IP.
onRateLimited((seconds) => sharedAuditPacer.backOff(Date.now() + seconds * 1000));

const TIMED_OUT = Symbol("timed out");
const STOPPED = Symbol("stopped");

/**
 * Resolves to the promise's value, or TIMED_OUT if `ms` passes first. On a timeout
 * `onTimeout` runs (to cancel the work) and the promise is left to settle.
 */
async function withDeadline<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T | typeof TIMED_OUT> {
  if (ms <= 0) {
    onTimeout?.();
    promise.catch(() => {});
    return TIMED_OUT;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  try {
    const winner = await Promise.race([promise, deadline]);
    if (winner === TIMED_OUT) {
      onTimeout?.();
      promise.catch(() => {});
    }
    return winner;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves to the promise's value, or STOPPED as soon as `signal` is aborted (the
 * promise is then left to settle; whoever observes it still sees how it ends).
 */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | typeof STOPPED> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.resolve(STOPPED);
  }
  return new Promise<T | typeof STOPPED>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      resolve(STOPPED);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

/**
 * Identifies a device list by its device UIDs in paging order (hostname, then UID), so a
 * continuation can tell that the list has changed: a device added, removed or moved, or a
 * hostname change that moves a device to another position.
 */
export function deviceListVersion(orderedUids: string[]): string {
  return createHash("sha256")
    .update(orderedUids.join("\n"), "utf8")
    .digest("base64url")
    .slice(0, 16);
}

export interface SiteHardwareConfig {
  budgetMs: number;
  pageSize: number;
  /** One line per environment value that was ignored or clamped. */
  warnings: string[];
}

function envInt(
  env: Record<string, string | undefined>,
  name: string,
  fallback: number,
  lo: number,
  hi: number,
  warnings: string[]
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    // The value itself is not repeated: a secret pasted into the wrong setting must not reach the logs.
    warnings.push(`${name} is not a whole number; using the default ${fallback}.`);
    return fallback;
  }
  const n = Number(raw);
  if (n < lo || n > hi) {
    const clamped = Math.min(hi, Math.max(lo, n));
    warnings.push(`${name}=${raw} is outside ${lo}-${hi}; using ${clamped}.`);
    return clamped;
  }
  return n;
}

function processEnv(): Record<string, string | undefined> {
  return typeof process !== "undefined" && process.env ? process.env : {};
}

/**
 * Reads DATTO_SITE_HARDWARE_BUDGET_MS (milliseconds, MIN_BUDGET_MS-MAX_BUDGET_MS, default
 * DEFAULT_BUDGET_MS) and DATTO_SITE_HARDWARE_PAGE_SIZE (devices, 1-MAX_PAGE_SIZE, default
 * DEFAULT_PAGE_SIZE). A value that is not a whole number is ignored; one out of range is
 * clamped. Either way a warning says so.
 */
export function siteHardwareConfig(env: Record<string, string | undefined> = processEnv()): SiteHardwareConfig {
  const warnings: string[] = [];
  const budgetMs = envInt(env, "DATTO_SITE_HARDWARE_BUDGET_MS", DEFAULT_BUDGET_MS, MIN_BUDGET_MS, MAX_BUDGET_MS, warnings);
  const pageSize = envInt(env, "DATTO_SITE_HARDWARE_PAGE_SIZE", DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, warnings);
  return { budgetMs, pageSize, warnings };
}

export interface HardwareRow {
  deviceUid: string;
  hostname: string;
  deviceType?: string;
  /** Datto's device class (`device`, `printer`, `esxihost`...), which picks the audit route. */
  deviceClass?: string;
  online?: boolean;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  error?: string;
}

export interface SiteHardwareResult {
  siteUid: string;
  totalDevices: number;
  offset: number;
  returned: number;
  devices: HardwareRow[];
  nextOffset?: number;
  /**
   * Identifies the device list this result was paged from. Pass it back with `nextOffset`:
   * if the list has changed in between, the continuation is refused (see `listChanged`).
   */
  listVersion?: string;
  /** The device list changed since the `listVersion` passed in: nothing was read; start again at offset 0. */
  listChanged?: { message: string };
  /** The site has more devices than SITE_DEVICE_LIST_LIMIT; only that many are covered. */
  listTruncated?: boolean;
  /** Set when Datto rate-limited the audits: the caller must wait before continuing. */
  rateLimited?: { message: string; retryAfterSeconds?: number };
  notes?: string[];
}

/**
 * Permit for one HTTP request. A dependency must await it immediately before every request
 * it sends to Datto: after authentication (so a slow token request cannot push the send into
 * another call's slot) and again before any re-send, such as the one retry after a 401. It
 * waits for this request's slot on the shared pacer, so every request from every call is
 * spaced `gapMs` apart when it is sent, and throws RequestCancelled, so nothing is sent,
 * when the call's time budget is spent or a rate-limit backoff is running.
 *
 * Called with `"auth"`, it only checks (no slot is taken): a dependency awaits it that way
 * before requesting a token on the call's behalf, including the refresh after a 401 that
 * answers after the call has timed out or a backoff has started, so such a late answer does
 * not start new traffic. Requests already in flight are not cancelled, so a late 429 is
 * still seen and recorded.
 */
export type BeforeSend = (stage?: "auth") => Promise<void>;

export interface SiteHardwareDeps {
  /**
   * Every device in the site (list entries as Datto returns them, including `deviceClass`).
   * Await `beforeSend` immediately before each page request (see BeforeSend), and stop
   * requesting pages when `signal` is aborted (a deadline or a rate-limit backoff).
   */
  listDevices: (signal: AbortSignal, beforeSend: BeforeSend) => Promise<unknown[]>;
  /**
   * One device's audit, from the route for its `deviceClass` (`printer` and `esxihost` have
   * their own; anything else uses the generic device audit). Await `beforeSend`
   * immediately before each request (see BeforeSend).
   */
  audit: (deviceUid: string, beforeSend: BeforeSend, deviceClass?: string) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Shared request pacing (default: sharedAuditPacer, one per process). */
  pacer?: AuditPacer;
}

export interface SiteHardwareOptions {
  offset?: number;
  max?: number;
  gapMs?: number;
  budgetMs?: number;
  /** Most devices read per call; `max` is clamped to it (default DEFAULT_PAGE_SIZE). */
  pageSize?: number;
  /** How many listed devices to cover at most (default SITE_DEVICE_LIST_LIMIT). */
  listLimit?: number;
  /** The `listVersion` of the result whose `nextOffset` is being continued from. */
  listVersion?: string;
}

function field(obj: unknown, key: string): unknown {
  return obj && typeof obj === "object" ? (obj as Record<string, unknown>)[key] : undefined;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** A site device's online flag: `online` as Datto sends it, or `isOnline` as the SDK types it. */
function onlineOf(d: unknown): boolean | undefined {
  const online = field(d, "online");
  if (typeof online === "boolean") return online;
  const isOnline = field(d, "isOnline");
  return typeof isOnline === "boolean" ? isOnline : undefined;
}

/** Clamps a caller-supplied number to a whole number within [lo, hi], or the fallback. */
export function clampInt(v: unknown, fallback: number, lo: number, hi: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.min(hi, Math.max(lo, n));
}

/**
 * Manufacturer, model and serial number from an audit of any device class. All three
 * audits carry `systemInfo.manufacturer` and `systemInfo.model`; the serial number is
 * `bios.serialNumber` on a generic device, `systemInfo.serviceTag` on an ESXi host and
 * `snmpInfo.snmpSerial` on a printer. Top-level fields are read as a last resort.
 */
export function hardwareFromAudit(
  audit: unknown,
  deviceClass?: string
): { manufacturer: string | null; model: string | null; serialNumber: string | null } {
  const sys = field(audit, "systemInfo");
  const cls = deviceClass?.toLowerCase();
  const serial =
    str(field(field(audit, "bios"), "serialNumber")) ??
    (cls === "esxihost" ? str(field(sys, "serviceTag")) : null) ??
    (cls === "printer" ? str(field(field(audit, "snmpInfo"), "snmpSerial")) : null) ??
    str(field(audit, "serialNumber"));
  return {
    manufacturer: str(field(sys, "manufacturer")) ?? str(field(audit, "manufacturer")),
    model: str(field(sys, "model")) ?? str(field(audit, "model")),
    serialNumber: serial,
  };
}

/**
 * Reads the manufacturer, model and serial number of the devices in one site from their
 * audits, in hostname order, within a time budget and Datto's rate limit (see the module
 * comment).
 *
 * - Every HTTP request the dependencies send must first await the `beforeSend` permit they
 *   are given (see BeforeSend): that is where requests are spaced, and where a spent budget
 *   or a running backoff stops them.
 * - A budget that runs out while the device list is still being read throws an Error (no
 *   `nextOffset`: there is nothing to continue from, and the list is not usable). Try again,
 *   with a larger budget if the client allows it.
 * - A budget that runs out before the first audit of the call is read throws an Error and
 *   logs a line to stderr: continuing from the same offset could repeat forever.
 * - A budget that runs out after the list was read, including while an audit is pending,
 *   returns the rows read so far and `nextOffset`, the position in the hostname-sorted list
 *   of the first device not read. Call again with that `offset` (and the result's
 *   `listVersion`) to continue.
 * - A rate limit on the device listing's own request (its 429, or a confirmed IP block)
 *   rejects with that vendor error, like any other listing failure: there is no
 *   `rateLimited` and no `nextOffset`, since the list is not usable. The error carries
 *   the vendor's status and wait (see rateLimitDetails).
 * - Any other rate limit stops it without retrying and returns `rateLimited` with how long
 *   to wait, plus `nextOffset` to continue from: an audit's own 429 or IP block, or a
 *   backoff another request recorded (before the listing, while it ran, or while an audit
 *   was pending).
 * - With `opts.listVersion` and a list that has changed since, nothing is read and
 *   `listChanged` says to start again at offset 0.
 */
export async function siteHardware(
  siteUid: string,
  deps: SiteHardwareDeps,
  opts: SiteHardwareOptions = {}
): Promise<SiteHardwareResult> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const offset = clampInt(opts.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const pageSize = clampInt(opts.pageSize, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const max = clampInt(opts.max, Math.min(DEFAULT_MAX_DEVICES, pageSize), 1, pageSize);
  const gapMs = opts.gapMs ?? DEFAULT_GAP_MS;
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const pacer = deps.pacer ?? sharedAuditPacer;
  const started = now();
  /**
   * Once this call stops waiting for a request (its time budget ran out, or a backoff ended
   * an audit wait), it is closed for good: a request it abandoned must not be sent, nor
   * start a token request after a late 401, even if the clock then moves backwards.
   */
  let closed: "deadline" | "backoff" | undefined;
  const remaining = () => {
    if (closed) return 0;
    const left = budgetMs - (now() - started);
    if (left <= 0) closed = "deadline";
    return left;
  };
  /**
   * The send permit (see BeforeSend): checks the backoff and the budget, waits for this
   * request's slot on the shared pacer, then checks again, since the wait can overrun and
   * a backoff can start meanwhile. A slot that could not be used within the budget is
   * never taken: an unused slot would hold up every other call.
   */
  const sendPermit = async (stillWanted?: () => void, stage?: "auth"): Promise<void> => {
    const check = (): void => {
      if (closed) throw new RequestCancelled(closed);
      stillWanted?.();
      if (pacer.backoffSeconds(now()) > 0) throw new RequestCancelled("backoff");
      if (remaining() <= 0) throw new RequestCancelled("deadline");
    };
    check();
    if (stage === "auth") return;
    const at = now();
    if (at - started + pacer.waitFor(at) >= budgetMs) throw new RequestCancelled("deadline");
    const wait = pacer.reserve(at, gapMs);
    if (wait > 0) await sleep(wait);
    check();
    // A late wakeup (a stalled event loop) can release several reserved slots at once:
    // space each send from the one actually made last, re-checking after every wait.
    for (;;) {
      const extra = pacer.claimSend(now(), gapMs);
      if (extra === 0) return;
      if (now() - started + extra >= budgetMs) throw new RequestCancelled("deadline");
      await sleep(extra);
      check();
    }
  };
  const auditBeforeSend: BeforeSend = (stage) => sendPermit(undefined, stage);

  /**
   * Records a confirmed rate limit from a listing or audit request on the shared pacer,
   * even when it arrives after this call has stopped waiting for that request, so no call
   * sends more requests during Datto's cooldown. A 403 only presumed to be the IP block
   * (a bare 403 during the cooldown) is reported but never starts or extends the backoff,
   * so a permissions error cannot pause every other scan. The promise is returned unchanged.
   */
  const observeRateLimit = <T>(request: Promise<T>): Promise<T> => {
    request.catch((error: unknown) => {
      const rateLimit = settleRateLimit(error);
      if (rateLimit === undefined) return;
      const { retryAfterSeconds } = rateLimitDetails(rateLimit);
      if (isConfirmedRateLimitError(rateLimit)) pacer.backOff(now() + (retryAfterSeconds ?? 60) * 1000);
    });
    return request;
  };

  /**
   * Result for a call that audited nothing because of a rate limit: a backoff was running
   * before or after the listing, or the listing was cut short by one (`interrupted`), in
   * which case the devices it returned are incomplete and must not be used.
   */
  const backedOffBeforeListing = (seconds: number, interrupted = false): SiteHardwareResult => ({
    siteUid,
    totalDevices: 0,
    offset,
    returned: 0,
    devices: [],
    nextOffset: offset,
    ...(opts.listVersion !== undefined ? { listVersion: opts.listVersion } : {}),
    rateLimited: {
      message:
        (interrupted
          ? "A Datto RMM rate limit reported by another request interrupted the device listing, so the list is incomplete and nothing was audited. "
          : "Datto RMM rate-limited another request, so the site's devices were not listed. ") +
        `Try again in ${seconds} s.`,
      retryAfterSeconds: seconds,
    },
    notes: [`Stopped before listing the devices: a Datto RMM rate limit is in effect. Try again in ${seconds} s, continuing with offset ${offset}.`],
  });

  const listLimit = opts.listLimit ?? SITE_DEVICE_LIST_LIMIT;
  const backoffBefore = pacer.backoffSeconds(now());
  if (backoffBefore > 0) return backedOffBeforeListing(backoffBefore);
  // Aborted at the deadline, or when any call records a rate limit, so a multi-page
  // listing stops requesting pages.
  const listing = new AbortController();
  // Why the listing was stopped: the time budget ran out, or a rate limit was recorded.
  let listingStop: "deadline" | "backoff" | undefined;
  const stopListing = (reason: "deadline" | "backoff") => {
    listingStop ??= reason;
    listing.abort();
  };
  const stopListening = pacer.onBackOff(() => stopListing("backoff"));
  const listingBeforeSend: BeforeSend = (stage) =>
    sendPermit(() => {
      if (listing.signal.aborted) throw new RequestCancelled(listingStop ?? "backoff");
    }, stage);
  let listedOrTimeout: unknown[] | typeof TIMED_OUT | typeof STOPPED;
  try {
    // A backoff recorded while a page is pending ends the wait at once (the pending
    // request cannot be cancelled, but its late answer is still observed for a rate limit).
    // The race is attached before the observer, so the listing's own error (say its 429)
    // is what this call reports, not the abort that error then triggers.
    const listingRequest = deps.listDevices(listing.signal, listingBeforeSend);
    const listingOrStop = untilAborted(listingRequest, listing.signal);
    observeRateLimit(listingRequest);
    listedOrTimeout = await withDeadline(listingOrStop, remaining(), () => stopListing("deadline"));
  } catch (error) {
    if (!(error instanceof RequestCancelled)) throw error;
    // A page was stopped before it was sent: same outcome as an abort for that reason.
    stopListing(error.reason);
    listedOrTimeout = STOPPED;
  } finally {
    stopListening();
  }
  if (listedOrTimeout === TIMED_OUT || listingStop === "deadline") {
    throw new Error(
      `Listing the devices in site ${siteUid} did not finish within the ${Math.ceil(budgetMs / 1000)} s time budget, ` +
        "so no audits were read and there is no offset to continue from. Try again (with a larger " +
        "DATTO_SITE_HARDWARE_BUDGET_MS if the client allows longer tool calls)."
    );
  }
  // A listing aborted by a rate limit returns only the devices read before the abort.
  // Never treat that as the whole site, even when the backoff has already ended.
  if (listedOrTimeout === STOPPED || listing.signal.aborted) {
    return backedOffBeforeListing(Math.max(1, pacer.backoffSeconds(now())), true);
  }
  const backoffAfterListing = pacer.backoffSeconds(now());
  if (backoffAfterListing > 0) return backedOffBeforeListing(backoffAfterListing);
  const listedRaw = listedOrTimeout;
  const listTruncated = listedRaw.length > listLimit;
  const listed = listTruncated ? listedRaw.slice(0, listLimit) : listedRaw;
  const all = listed
    .map((d) => ({
      uid: str(field(d, "uid")),
      hostname: str(field(d, "hostname")) ?? "",
      deviceType: str(field(field(d, "deviceType"), "category")) ?? undefined,
      deviceClass: str(field(d, "deviceClass")) ?? undefined,
      online: onlineOf(d),
    }))
    .filter(
      (
        d
      ): d is { uid: string; hostname: string; deviceType: string | undefined; deviceClass: string | undefined; online: boolean | undefined } =>
        d.uid !== null
    )
    .sort(
      (a, b) =>
        a.hostname.toLowerCase().localeCompare(b.hostname.toLowerCase()) ||
        (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0)
    );
  const listVersion = deviceListVersion(all.map((d) => d.uid));

  // An offset only means the same device in the same list. If the list has changed since
  // the result being continued (a device added, removed, moved, or renamed so it changes
  // position), it could skip or repeat
  // devices without any sign, so refuse and ask for a fresh start instead.
  if (opts.listVersion !== undefined && opts.listVersion !== listVersion) {
    const message =
      `The devices in site ${siteUid} have changed since the listVersion given ` +
      `(a device was added, removed, moved or renamed), so offset ${offset} no longer points at the same device. ` +
      "Nothing was read. Start again with offset 0 and no listVersion.";
    return {
      siteUid,
      totalDevices: all.length,
      offset,
      returned: 0,
      devices: [],
      listVersion,
      listChanged: { message },
      notes: [message],
    };
  }

  const slice = all.slice(offset, offset + max);
  const rows: HardwareRow[] = [];
  const notes: string[] = [];
  let stoppedAt: number | undefined;
  let rateLimited: SiteHardwareResult["rateLimited"];

  for (let i = 0; i < slice.length; i++) {
    const d = slice[i];
    // Stop early, without taking a slot, when the next one could not be used in time.
    const at = now();
    if (at - started + pacer.waitFor(at) >= budgetMs) {
      stoppedAt = offset + i;
      notes.push(`Stopped at the time limit after ${rows.length} devices; continue with offset ${stoppedAt}.`);
      break;
    }
    // Another call may have been rate-limited (or before this one started): send nothing
    // more until that backoff ends.
    const backoff = pacer.backoffSeconds(now());
    if (backoff > 0) {
      stoppedAt = offset + i;
      rateLimited = {
        message: `Datto RMM rate-limited another request, so no more audits were sent. Try again in ${backoff} s.`,
        retryAfterSeconds: backoff,
      };
      notes.push(`Stopped: a Datto RMM rate limit is in effect. Try again in ${backoff} s, continuing with offset ${stoppedAt}.`);
      break;
    }
    const base = {
      deviceUid: d.uid,
      hostname: d.hostname,
      deviceType: d.deviceType,
      ...(d.deviceClass !== undefined ? { deviceClass: d.deviceClass } : {}),
      online: d.online,
    };
    try {
      // The permit (auditBeforeSend) waits for this request's slot right before it is sent.
      // A backoff recorded while the audit is pending ends the wait at once: the request
      // cannot be cancelled, but its late answer is still observed for a rate limit. The
      // race is attached before the observer, so the audit's own error (say its 429) is what
      // this call reports, not the backoff that error then records.
      const auditStop = new AbortController();
      const stopAuditWait = pacer.onBackOff(() => auditStop.abort());
      let audit: unknown;
      try {
        const auditRequest = deps.audit(d.uid, auditBeforeSend, d.deviceClass);
        const auditOrStop = untilAborted(auditRequest, auditStop.signal);
        observeRateLimit(auditRequest);
        audit = await withDeadline(auditOrStop, remaining());
      } finally {
        stopAuditWait();
      }
      if (audit === STOPPED) {
        closed ??= "backoff";
        stoppedAt = offset + i;
        const seconds = Math.max(1, pacer.backoffSeconds(now()));
        rateLimited = {
          message: `Datto RMM rate-limited another request while an audit was pending, so no more audits were sent. Try again in ${seconds} s.`,
          retryAfterSeconds: seconds,
        };
        notes.push(`Stopped: a Datto RMM rate limit is in effect. Try again in ${seconds} s, continuing with offset ${stoppedAt}.`);
        break;
      }
      if (audit === TIMED_OUT) {
        closed ??= "deadline";
        stoppedAt = offset + i;
        notes.push(
          `Stopped at the time limit while waiting for an audit, after ${rows.length} devices; continue with offset ${stoppedAt}.`
        );
        break;
      }
      rows.push({ ...base, ...hardwareFromAudit(audit, d.deviceClass) });
    } catch (error) {
      if (error instanceof RequestCancelled) {
        // Checked at the last moment (after authentication): nothing was sent.
        stoppedAt = offset + i;
        if (error.reason === "backoff") {
          const seconds = Math.max(1, pacer.backoffSeconds(now()));
          rateLimited = {
            message: `Datto RMM rate-limited another request, so no more audits were sent. Try again in ${seconds} s.`,
            retryAfterSeconds: seconds,
          };
          notes.push(`Stopped: a Datto RMM rate limit is in effect. Try again in ${seconds} s, continuing with offset ${stoppedAt}.`);
        } else {
          notes.push(`Stopped at the time limit after ${rows.length} devices; continue with offset ${stoppedAt}.`);
        }
        break;
      }
      // One cooldown read decides both that this call stops and how it is reported.
      const rateLimit = settleRateLimit(error);
      if (rateLimit !== undefined) {
        // Never retried: continuing after a 429 gets the source IP blocked. This call stops
        // either way; a presumed block (a bare 403 during the cooldown) is reported but does
        // not back off other calls (see observeRateLimit).
        const { message, retryAfterSeconds } = rateLimitDetails(rateLimit);
        rateLimited = { message, retryAfterSeconds };
        // Concurrent calls sharing the pacer stop too, instead of sending queued audits.
        if (isConfirmedRateLimitError(rateLimit)) pacer.backOff(now() + (retryAfterSeconds ?? 60) * 1000);
        stoppedAt = offset + i;
        notes.push(
          `Stopped: Datto RMM rate-limited this audit (${message.slice(0, 120)}). Try again in ${retryAfterSeconds ?? 60} s, ` +
            `continuing with offset ${stoppedAt}.`
        );
        break;
      }
      rows.push({
        ...base,
        manufacturer: null,
        model: null,
        serialNumber: null,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
    }
  }

  // No progress: the budget ran out before a single audit was read (often because listing
  // a large site took most of it). Returning 0 rows and nextOffset === offset would let a
  // caller that continues from nextOffset repeat the same call forever, so fail instead
  // and say how to get past it. A rate-limit stop is not this case: it says how long to wait.
  if (rows.length === 0 && slice.length > 0 && stoppedAt === offset && rateLimited === undefined) {
    const elapsedMs = now() - started;
    console.error(
      `[datto-rmm-mcp] datto_site_hardware made no progress: site ${siteUid}, offset ${offset}, ` +
        `${all.length} devices listed, ${elapsedMs} ms of a ${budgetMs} ms budget used before the first audit`
    );
    throw new Error(
      `Reading the hardware of site ${siteUid} made no progress: the ${Math.ceil(budgetMs / 1000)} s time budget ` +
        `ran out before any audit was read (listing ${all.length} devices used most of it), so there is no ` +
        "offset to continue from. Try again, with a larger DATTO_SITE_HARDWARE_BUDGET_MS if the client allows " +
        "longer tool calls."
    );
  }

  let nextOffset = stoppedAt;
  if (nextOffset === undefined && offset + slice.length < all.length) {
    nextOffset = offset + slice.length;
  }
  if (nextOffset !== undefined && stoppedAt === undefined) {
    notes.push(`${all.length - nextOffset} more devices; continue with offset ${nextOffset} and listVersion ${listVersion}.`);
  }
  if (listTruncated) {
    notes.push(
      `This site has more than ${listLimit} devices; only the first ${listLimit} (in Datto's order) are covered, so the results are incomplete.`
    );
  }
  const missing = rows.filter((r) => !r.error && r.manufacturer === null).length;
  if (missing > 0) {
    notes.push(`${missing} device(s) report no manufacturer in their audit (often an audit that has not run yet).`);
  }

  return {
    siteUid,
    totalDevices: all.length,
    offset,
    returned: rows.length,
    devices: rows,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    listVersion,
    ...(listTruncated ? { listTruncated } : {}),
    ...(rateLimited ? { rateLimited } : {}),
    ...(notes.length ? { notes } : {}),
  };
}
