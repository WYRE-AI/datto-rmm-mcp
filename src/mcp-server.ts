/**
 * Shared MCP server factory for Datto RMM.
 *
 * This module is **side-effect free** (importing it never starts a transport),
 * so it can be reused by every entrypoint:
 * - `index.ts` — stdio + Node HTTP transport
 * - `worker.ts` — Cloudflare Workers (Web Standard) transport
 *
 * All tools are exposed upfront for universal MCP client compatibility. A fresh
 * server is created per request (for credential isolation in HTTP/Workers mode).
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  DattoRmmClient,
  type Component,
  type Device,
  type Platform,
} from "@wyre-ai/node-datto-rmm";
import { elicitSelection } from "./utils/elicitation.js";
import {
  ALERT_CARD_META,
  ALERT_CARD_RESOURCE_URI,
  MCP_APP_RESOURCE_MIME,
  applyBrandInjection,
  brandFromEnv,
  buildAlertCard,
} from "./alert-card.js";
import { ALERT_CARD_HTML } from "./generated/alert-card-html.js";
import { dattoApiGet, getDevicePatches, getSitePatches } from "./patches.js";
import { MAX_UDF_VALUE_LENGTH, parseDeviceUid, parseUdfFields, refuseHiddenUdfs } from "./udf.js";
import { listDeviceJobs } from "./device-jobs.js";
import { rateLimitDetails } from "./rate-limit.js";
import {
  siteHardware,
  siteHardwareConfig,
  DEFAULT_MAX_DEVICES,
  SITE_DEVICE_LIST_LIMIT,
  type BeforeSend,
} from "./site-hardware.js";
import { hiddenUdfKeys, redactUdfs } from "./udf-redact.js";
import {
  WriteValidationError,
  dattoApiWrite,
  moveDeviceEnabled,
  onlyKeys,
  MAX_JOB_NAME_LENGTH,
  requireJobName,
  requireUid,
  validateQuickJobVariables,
} from "./writes.js";
import {
  applyUntrustedContentMarkers,
  markersEnabled,
  wrapUntrustedContent,
  type ToolResultLike,
} from "./untrusted-content.js";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface DattoCredentials {
  apiKey: string;
  apiSecretKey: string;
  platform: Platform;
}

const VALID_PLATFORMS: Platform[] = [
  "pinotage",
  "merlot",
  "concord",
  "vidal",
  "zinfandel",
  "syrah",
];

/**
 * Resolve a platform string to a valid Platform, defaulting to "concord".
 */
export function resolvePlatform(platform: string | undefined): Platform {
  return platform && VALID_PLATFORMS.includes(platform as Platform)
    ? (platform as Platform)
    : "concord";
}

/**
 * Read credentials from environment variables (stdio / env HTTP mode).
 */
export function getCredentials(): DattoCredentials | null {
  const apiKey = process.env.DATTO_API_KEY || process.env.X_API_KEY;
  const apiSecretKey = process.env.DATTO_API_SECRET || process.env.X_API_SECRET;
  const platformEnv = process.env.DATTO_PLATFORM || "concord";

  if (!apiKey || !apiSecretKey) {
    return null;
  }

  return { apiKey, apiSecretKey, platform: resolvePlatform(platformEnv) };
}

/**
 * Resolve per-request gateway credentials from a header accessor.
 *
 * Works with any transport: pass a getter that returns a (lowercased) header
 * value. Returns `{ creds }` when the required headers are present, or
 * `{ error }` otherwise.
 *
 * Gateway header mapping:
 *   X-Datto-API-Key    -> apiKey
 *   X-Datto-API-Secret -> apiSecretKey
 *   X-Datto-Platform   -> platform (optional, defaults to concord)
 */
export function resolveGatewayCredentials(
  getHeader: (lowerName: string) => string | undefined
): { creds?: DattoCredentials; error?: string } {
  const apiKey = getHeader("x-datto-api-key");
  const apiSecret = getHeader("x-datto-api-secret");
  const platform = getHeader("x-datto-platform");

  if (!apiKey || !apiSecret) {
    return {
      error:
        "Gateway mode requires X-Datto-API-Key and X-Datto-API-Secret headers",
    };
  }

  return {
    creds: {
      apiKey,
      apiSecretKey: apiSecret,
      platform: resolvePlatform(platform),
    },
  };
}

function createClient(creds: DattoCredentials): DattoRmmClient {
  return new DattoRmmClient({
    apiKey: creds.apiKey,
    apiSecretKey: creds.apiSecretKey,
    platform: creds.platform,
    // Never retry a 429: Datto blocks the source IP (403, about 5 minutes)
    // when requests continue after one. Older SDKs retry 3 times by default.
    rateLimit: { maxRetries: 0 },
  });
}

/** Environment warnings already logged, so each is reported once per process. */
const loggedConfigWarnings = new Set<string>();

/** Logs invalid DATTO_SITE_HARDWARE_* values to stderr (stdout carries the stdio transport). */
function warnSiteHardwareConfig(warnings: string[]): void {
  for (const warning of warnings) {
    if (loggedConfigWarnings.has(warning)) continue;
    loggedConfigWarnings.add(warning);
    console.error(`[datto-rmm-mcp] ${warning}`);
  }
}

// ---------------------------------------------------------------------------
// Helper to collect items from async iterator
// ---------------------------------------------------------------------------

async function collectItems<T>(
  iterable: AsyncIterable<T>,
  max: number
): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
    if (items.length >= max) break;
  }
  return items;
}

/** Largest page the Datto RMM API returns for a device list. */
const SITE_DEVICE_PAGE_MAX = 250;

/** The audit route segment for a Datto device class: printers and ESXi hosts have their own. */
function auditRouteFor(deviceClass?: string): "printer" | "esxihost" | "device" {
  const cls = deviceClass?.toLowerCase();
  return cls === "printer" ? "printer" : cls === "esxihost" ? "esxihost" : "device";
}

/**
 * Lists a site's devices page by page (at most `max`), awaiting `beforeSend` right before
 * every page request (after authentication) so the pages share the hardware scans' pacing,
 * and stopping as soon as `signal` is aborted. The first request asks for the largest page
 * (SITE_DEVICE_PAGE_MAX); each next page is the `nextPageUrl` Datto returns. A
 * `nextPageUrl` already read means Datto did not reach the last page, so the listing
 * fails as incomplete instead of being returned as the whole site.
 *
 * Pages are read with dattoApiGet, one attempt each: the SDK re-sends a read once after a
 * 5xx, and that retry would not check the shared backoff.
 */
async function listSiteDevicesPaced(
  creds: DattoCredentials,
  siteUid: string,
  max: number,
  signal: AbortSignal,
  beforeSend: BeforeSend
): Promise<unknown[]> {
  const items: unknown[] = [];
  let next: string | null = `/v2/site/${encodeURIComponent(siteUid)}/devices?max=${SITE_DEVICE_PAGE_MAX}`;
  const read = new Set<string>();
  while (next && items.length < max) {
    read.add(next);
    if (signal.aborted) break;
    const response: { devices?: unknown[]; pageDetails?: { nextPageUrl?: string | null } } = await dattoApiGet(
      creds,
      next,
      beforeSend
    );
    items.push(...(response.devices ?? []));
    if (signal.aborted) break;
    const following: string | null = response.pageDetails?.nextPageUrl ?? null;
    if (following && read.has(following)) {
      throw new Error(
        `Datto RMM returned a device page link for site ${siteUid} that had already been read, so the device list ` +
          "is incomplete. Nothing was audited and there is no offset to continue from. Try again later."
      );
    }
    next = following;
  }
  return items.slice(0, max);
}

// ---------------------------------------------------------------------------
// Hostname lookup helper
// ---------------------------------------------------------------------------

/**
 * Query params for device list endpoints. The Datto RMM API supports
 * server-side hostname filtering (substring match) on both
 * `GET /v2/account/devices` and `GET /v2/site/{siteUid}/devices`. The SDK's
 * typed params only cover pagination, but it forwards extra query params
 * verbatim, so we pass `hostname` through and refine the (already narrowed)
 * result client-side for exact matching.
 */
interface DeviceSearchQuery {
  hostname?: string;
  page?: number;
  max?: number;
}

/**
 * The SDK returns raw Datto RMM API payloads; these runtime field names are
 * not part of the SDK's typed `Device` interface yet.
 */
type RawDevice = Device & {
  online?: boolean;
  lastSeen?: number | string;
  intIpAddress?: string;
  portalUrl?: string;
};

/** Lightweight device summary returned by datto_find_device. */
export interface DeviceMatch {
  uid: string;
  hostname: string;
  siteUid?: string;
  siteName?: string;
  online?: boolean;
  intIpAddress?: string;
  operatingSystem?: string;
  lastSeen?: number | string;
  portalUrl?: string;
}

export async function findDevicesByHostname(
  client: DattoRmmClient,
  hostname: string,
  options: { siteUid?: string; exactMatch?: boolean; max?: number } = {}
): Promise<DeviceMatch[]> {
  const needle = hostname.trim().toLowerCase();
  const { siteUid, exactMatch = true, max = 25 } = options;

  // One server-filtered page (API page cap: 250) is plenty for a hostname
  // lookup; the API's hostname filter does the heavy lifting server-side.
  const query: DeviceSearchQuery = { hostname: needle, max: 250 };
  const response = siteUid
    ? await client.sites.devices(siteUid, query)
    : await client.account.devices(query);

  return (response.devices ?? [])
    .filter((device) => {
      const candidate = device.hostname?.trim().toLowerCase();
      if (!candidate) return false;
      return exactMatch ? candidate === needle : candidate.includes(needle);
    })
    .slice(0, Math.max(1, max))
    .map((device) => {
      const raw = device as RawDevice;
      return {
        uid: device.uid,
        hostname: device.hostname,
        siteUid: device.siteUid,
        siteName: device.siteName,
        online: raw.online ?? raw.isOnline,
        intIpAddress: raw.intIpAddress,
        operatingSystem: device.operatingSystem,
        lastSeen: raw.lastSeen ?? raw.lastSeenAt,
        portalUrl: raw.portalUrl,
      };
    });
}

// ---------------------------------------------------------------------------
// Component catalogue
// ---------------------------------------------------------------------------

/**
 * The published `@wyre-ai/node-datto-rmm@1.1.0` `Component` type is a
 * good-faith guess at the `GET /v2/account/components` response shape, not
 * a verified spec. Confirmed live against a real account (2026-09-26,
 * `GET /account/components?max=250`, 250+ components inspected): every
 * component has exactly `id`, `credentialsRequired`, `uid`, `name`,
 * `description`, `categoryCode`, `variables` — there is no `level` or
 * `category` field at all. Datto does not expose a component's security
 * Level over this endpoint (see the tool description for what that means
 * for diagnosing datto_run_quickjob failures). `category` is kept as a
 * defensive fallback in case a differently-configured account or API
 * version ever sends it instead (see `RawDevice` above for the same
 * pattern), but `categoryCode` is what the live API actually returns.
 *
 * The SDK doesn't declare `variables` on `Component` at all, and its shape
 * isn't documented anywhere in the SDK's types, so each entry is read
 * defensively field-by-field in toComponentVariableSummary below.
 */
type RawComponent = Component & {
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: unknown[];
};

/**
 * Compact summary of one of a component's expected input variables — what
 * datto_run_quickjob's `variables` map needs to be filled in with to run
 * this component. The SDK doesn't type this shape, so every field is read
 * defensively and only included when present.
 */
export interface ComponentVariableSummary {
  name?: string;
  type?: string;
  defaultValue?: string;
  description?: string;
}

function toComponentVariableSummary(raw: unknown): ComponentVariableSummary {
  const v = (raw ?? {}) as Record<string, unknown>;
  const summary: ComponentVariableSummary = {};
  if (typeof v.name === "string") summary.name = v.name;
  if (typeof v.type === "string") summary.type = v.type;
  const defaultValue = v.defaultValue ?? v.default ?? v.value;
  if (typeof defaultValue === "string") summary.defaultValue = defaultValue;
  if (typeof v.description === "string") summary.description = v.description;
  return summary;
}

/** Component summary returned by datto_list_components. */
export interface ComponentMatch {
  uid: string;
  name: string;
  description?: string;
  categoryCode?: string;
  credentialsRequired?: boolean;
  variables?: ComponentVariableSummary[];
}

function toComponentMatch(component: Component): ComponentMatch {
  const raw = component as RawComponent;
  return {
    uid: component.uid,
    name: component.name,
    description: component.description,
    categoryCode: raw.categoryCode ?? raw.category,
    credentialsRequired: raw.credentialsRequired,
    variables: Array.isArray(raw.variables)
      ? raw.variables.map(toComponentVariableSummary)
      : undefined,
  };
}

// ---------------------------------------------------------------------------
// Lookups that run before a write
// ---------------------------------------------------------------------------

/** True for a 404 from the SDK, whichever error class it used. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { statusCode?: unknown }).statusCode === 404 ||
      (error as { name?: unknown }).name === "DattoRmmNotFoundError")
  );
}

/**
 * The component with this UID from the account catalogue. A quick job can
 * only run a component found here, so no free-form script can be sent.
 * Reads the catalogue page by page and stops at the match.
 */
async function findComponent(client: DattoRmmClient, componentUid: string): Promise<Component> {
  for await (const component of client.account.componentsAll()) {
    if (component.uid === componentUid) return component;
  }
  throw new WriteValidationError(
    `No component with UID ${componentUid} in this account. Find one with datto_list_components. Nothing was run.`
  );
}

/** The device, or a clear "no such device" error (nothing is written). */
async function getDeviceForWrite(client: DattoRmmClient, deviceUid: string): Promise<Device> {
  try {
    const device = await client.devices.get(deviceUid);
    if (!device || typeof device !== "object") throw new Error("empty response");
    return device;
  } catch (error) {
    if (isNotFound(error) || (error instanceof Error && error.message === "empty response")) {
      throw new WriteValidationError(`No device with UID ${deviceUid}. Nothing was changed.`);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Quick job payload shape
// ---------------------------------------------------------------------------

/**
 * The correct `POST/PUT .../device/{uid}/quickjob` request body, verified
 * empirically against the live Datto RMM API (2026-09-14). The API rejects
 * the flat shape the published `@wyre-ai/node-datto-rmm@1.1.0` types declare
 * (`{ jobName, componentUid, variables }`) with HTTP 400
 * `{"errorMessage":"Failed to read request"}` — it never parses and no job
 * is created. It requires `componentUid` and `variables` nested under
 * `jobComponent`, with `variables` as an ARRAY of `{name, value}` pairs
 * rather than a key/value map:
 *
 *   { jobName, jobComponent: { componentUid, variables: [{name, value}] } }
 *
 * The library's exported `QuickJobRequest` type is still the wrong flat one,
 * and quick jobs are now sent with `dattoApiWrite` (writes.ts) rather than
 * the SDK's `createQuickJob`, so the SDK never retries one. Do NOT
 * "simplify" the payload back to the flat shape, it will start failing
 * against the real API again.
 */
interface QuickJobRequestBody {
  jobName: string;
  jobComponent: {
    componentUid: string;
    variables: { name: string; value: string }[];
  };
}

// ---------------------------------------------------------------------------
// Server factory — creates a fresh server per request (stateless HTTP mode)
// ---------------------------------------------------------------------------

/**
 * The returned server is NOT registered as "the" server anywhere here —
 * callers are responsible for binding it into the per-request `server-ref`
 * AsyncLocalStorage context (via `runWithServerRef` / `bindServerRef`) so
 * elicitation helpers (`utils/elicitation.ts`) resolve the right server
 * even after await gaps. See `utils/server-ref.ts` for why this matters.
 */
/**
 * Who is calling, when the server is fronted by a gateway that authenticates
 * end users itself.
 *
 * The Datto RMM API has no impersonation: every job records the API account
 * that created it, never the person who asked for it. On a shared service
 * account that makes the job history useless for answering "who ran this?" —
 * every entry names the integration. Carrying the caller's identity into the
 * job NAME is the only attribution the API allows.
 *
 * ADVISORY, not enforced. It affects labelling only, never authorization, and
 * a deployment without a gateway simply leaves it unset.
 */
export interface RequestContext {
  /** UPN/email of the end user, from the gateway. */
  callerUpn?: string;
}

/** Longest UPN carried into a job name. Real ones are far shorter; this only
 *  stops a malformed value from dominating the console's activity list. */
const MAX_CALLER_UPN_LENGTH = 64;

/**
 * Makes a gateway-supplied UPN safe to embed in a job name.
 *
 * Square brackets are removed, and that is the part that matters. The
 * attribution suffix is bracket-delimited, so a UPN containing `]` could
 * close it early and open a second one - `x] [admin@corp` would render as
 * `Job [x] [admin@corp]` and read as though the admin had run the job. It
 * would also defeat the idempotency check below. Real UPNs never contain
 * brackets, so removing them costs nothing.
 *
 * Control characters go too (they corrupt the console's rendering and this
 * log line), and the result is capped.
 *
 * @param raw - UPN as received from the gateway, if any.
 * @returns A UPN safe to embed, or undefined if nothing usable remains.
 */
function sanitizeCallerUpn(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x1f\x7f[\\\]]/g, "").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_CALLER_UPN_LENGTH);
}

/**
 * Appends ` [upn]` so a job in the Datto console names the human behind it.
 *
 * The suffix is always the gateway's own attribution and always last. A
 * caller-supplied name that already ends in some other bracketed text keeps
 * it and gains the attribution after it (`Job [ticket-12] [someone@corp]`) -
 * that text is part of the name the caller chose, not a competing claim about
 * who ran the job.
 *
 * The result never exceeds MAX_JOB_NAME_LENGTH: when the caller's name plus
 * the suffix would, the caller's part is shortened so the attribution is kept
 * whole. (A UPN is capped at MAX_CALLER_UPN_LENGTH, so at least
 * MAX_JOB_NAME_LENGTH - MAX_CALLER_UPN_LENGTH - 3 characters of the name remain.)
 *
 * @param jobName - Name as supplied by the caller (already within the limit).
 * @param callerUpn - Sanitized caller identity, if the gateway supplied one.
 * @returns The job name, attributed when a caller is known.
 */
function attributeJobName(jobName: string, callerUpn?: string): string {
  const upn = sanitizeCallerUpn(callerUpn);
  if (!upn) return jobName;
  // Idempotent: a retry, or a caller that already attributed the name, must
  // not accumulate duplicate suffixes.
  if (jobName.endsWith(`[${upn}]`)) return jobName;
  const suffix = ` [${upn}]`;
  const room = MAX_JOB_NAME_LENGTH - suffix.length;
  const name = jobName.length > room ? jobName.slice(0, room).trimEnd() : jobName;
  return `${name}${suffix}`;
}

/**
 * Creates an MCP server instance for a single request.
 *
 * @param credentialOverrides - Datto credentials for this request. Supplied
 * per request in gateway mode; falls back to the process environment
 * otherwise.
 * @param requestContext - Caller identity from the gateway, used to attribute
 * created quick jobs. Labelling only - never authorization.
 * @returns A configured server, to be connected to a transport and closed
 * when the request completes.
 */
export function createMcpServer(
  credentialOverrides?: DattoCredentials,
  requestContext?: RequestContext
): Server {
  const server = new Server(
    {
      name: "datto-rmm-mcp",
      version: "1.0.0",
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/ui": {},
        },
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // DATTO_SITE_HARDWARE_PAGE_SIZE sets the per-call device cap shown below.
    const siteHardwarePageSize = siteHardwareConfig().pageSize;
    const siteHardwareDefaultMax = Math.min(DEFAULT_MAX_DEVICES, siteHardwarePageSize);
    return {
      tools: [
        {
          name: "datto_list_devices",
          description:
            "List all devices in Datto RMM. Can filter by site. To look up a single device by hostname, use datto_find_device instead.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description:
                  "Filter devices by site UID (optional - if omitted, returns all devices)",
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_find_device",
          description:
            "Find a device by hostname and return its UID plus a lightweight summary. Use this before datto_get_device when the user provides a hostname instead of a UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              hostname: {
                type: "string",
                description: "Hostname to search for, for example APP-HV-HOST06",
              },
              siteUid: {
                type: "string",
                description:
                  "Optional site UID to narrow the hostname lookup to one site",
              },
              exactMatch: {
                type: "boolean",
                description:
                  "Require an exact (case-insensitive) hostname match. Set to false for partial/substring matching. Defaults to true.",
                default: true,
              },
              max: {
                type: "number",
                description:
                  "Maximum number of matching devices to return (default: 25)",
                default: 25,
              },
            },
            required: ["hostname"],
          },
        },
        {
          name: "datto_get_device",
          description:
            "Get full details for a specific device by its UID. If you only have a hostname, call datto_find_device first to resolve the UID.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_list_alerts",
          description: "List open alerts. Can filter by site.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description:
                  "Filter alerts by site UID (optional - if omitted, returns all account alerts)",
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_alert",
          description: "Get details for a specific alert by its UID",
          annotations: { readOnlyHint: true },
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID",
              },
            },
            required: ["alertUid"],
          },
        },
        {
          name: "datto_resolve_alert",
          description:
            "WRITE: resolve an open alert by its UID. Cannot be undone from the API. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          // Destructive in MCP's sense: it changes an existing alert's state (not additive) and cannot be undone.
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
          _meta: ALERT_CARD_META,
          inputSchema: {
            type: "object",
            properties: {
              alertUid: {
                type: "string",
                description: "The alert UID to resolve",
              },
            },
            required: ["alertUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_list_sites",
          description: "List all sites in the account",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_get_site",
          description: "Get details for a specific site by its UID",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_list_components",
          description:
            "List components (the scripts/monitors available to run as quick jobs) in the account, optionally filtered by a case-insensitive substring of the name. Use this to find a componentUid for datto_run_quickjob — otherwise there's no way to get one short of the Datto RMM web UI. Each result's `variables` lists what datto_run_quickjob's `variables` map needs to be filled in with to run that component. A quickjob HTTP 500 usually means the API user's security role is below the component's Level (Datto returns 500 where 403 belongs). The API does not expose component Level; check it in the RMM web UI under the component's settings before blaming the payload.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on component name, e.g. "disk" or "cleanup". Applied across every page of the account\'s component catalogue before truncating to max, so a match on a later page isn\'t missed.',
              },
              max: {
                type: "number",
                description: "Maximum number of results (default: 50)",
                default: 50,
              },
            },
          },
        },
        {
          name: "datto_run_quickjob",
          description:
            "WRITE: run an existing Datto RMM component on one device as a quick job. componentUid must be a component in the account catalogue (find it with datto_list_components); there is no way to send a free-form script. variables may only use names the component declares, as strings (booleans \"true\"/\"false\"). Datto runs quick jobs per device, so pass the device; pass siteUid too to have the job refused if the device is not in that site when it is checked just before the job is sent (Datto's quick-job request carries no site, so this does not bind the job itself to the site). Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds. Returns a job UID — pass it to datto_get_job, datto_get_job_components, datto_get_job_results, datto_get_job_stdout, and datto_get_job_stderr to follow the job, since this call itself is fire-and-forget.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID to run the job on",
              },
              siteUid: {
                type: "string",
                description:
                  "Optional. The site the device must be in when it is checked just before the job is sent; the job is refused if it is not. A pre-send check only: Datto's quick-job request carries no site.",
              },
              jobName: {
                type: "string",
                description: "Name for the quick job (at most 100 characters)",
              },
              componentUid: {
                type: "string",
                description: "UID of an existing component (from datto_list_components)",
              },
              variables: {
                type: "object",
                description: "Component variables by name (only names the component declares), string values",
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "jobName", "componentUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_move_device",
          description:
            "WRITE (admin): move a device to another site. Only available when the server sets DATTO_ENABLE_MOVE_DEVICE=true. The device then takes that site's policies, settings and variables. The device and the target site are checked first; moving a device to the site it is already in is refused. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID to move",
              },
              siteUid: {
                type: "string",
                description: "The UID of the site to move it to",
              },
            },
            required: ["deviceUid", "siteUid"],
            additionalProperties: false,
          },
        },
        {
          name: "datto_get_job",
          description:
            "Get status and details for a quick job by its UID (e.g. queued/running/completed, device count, timestamps). Use this after datto_run_quickjob to check whether the job finished and how it went.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID, returned by datto_run_quickjob",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_components",
          description:
            "Get the components (scripts/actions and their variables) that make up a quick job",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
            },
            required: ["jobUid"],
          },
        },
        {
          name: "datto_get_job_results",
          description:
            "Get the result of a quick job on one specific device — status, exit code, timing, and error message if it failed. Use datto_get_job first if you need to find which devices the job ran on.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID to get the job result for",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stdout",
          description:
            "Get the captured stdout output of a quick job on a specific device. Use this to diagnose what a script actually printed when a quick job's outcome is unclear.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_get_job_stderr",
          description:
            "Get the captured stderr output of a quick job on a specific device. Use this to diagnose why a quick job failed.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              jobUid: {
                type: "string",
                description: "The job UID",
              },
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["jobUid", "deviceUid"],
          },
        },
        {
          name: "datto_list_device_jobs",
          description:
            "List the jobs (quick jobs and scheduled jobs) that ran on a device, newest first, from the Datto RMM activity log. Use this to find a jobUid when you don't already have one, e.g. \"the last Get-NitroPDFInfo run on device X\" - then pass the jobUid and deviceUid to datto_get_job_results, datto_get_job_stdout or datto_get_job_stderr. Defaults to the last 7 days. Each row has the jobUid, job name, component name(s), deployment time and, for the job's most recent run, its status and run time. Datto RMM keeps results and output only for a job's LATEST run on a device, so for a recurring job the older rows carry no status and the output tools return the latest run. The API exposes no job end time. Requires the API user to have the Audit: View permission. If you only have a hostname, call datto_find_device first.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              since: {
                type: "string",
                description:
                  "Start of the window, ISO 8601 date or date-time (UTC if no offset), e.g. 2026-11-01. Defaults to 7 days before until.",
              },
              until: {
                type: "string",
                description:
                  "End of the window, ISO 8601 date or date-time. Defaults to now.",
              },
              name: {
                type: "string",
                description:
                  'Case-insensitive substring filter on the job name or its component name(s), e.g. "NitroPDF".',
              },
              max: {
                type: "number",
                description: "Maximum number of job runs to return (default: 25, max: 100)",
                default: 25,
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_get_device_audit",
          description:
            "Get audit data for a device (hardware, software, OS information)",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              auditType: {
                type: "string",
                enum: ["full", "software"],
                description:
                  "Type of audit: 'full' for complete audit or 'software' for software inventory only",
                default: "full",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_get_device_patches",
          description:
            "Get Windows patch installation status for a device - per-patch installed/missing/pending status, severity, reboot requirement, and KB article",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
            },
            required: ["deviceUid"],
          },
        },
        {
          name: "datto_site_hardware",
          description:
            "Manufacturer, model and serial number of the devices in one site (with hostname, device type and online state). " +
            "The device list and device details do not include manufacturer or model; this reads each device's audit, " +
            `paced to stay inside Datto's rate limit, up to ${siteHardwarePageSize} devices per call (default ${siteHardwareDefaultMax}). ` +
            "Use it to find devices by manufacturer or model, or with none recorded. When the result has nextOffset, " +
            "call again with that offset and the result's listVersion to continue; if the site's devices changed in between, " +
            "the call is refused and you start again at offset 0. Devices are sorted by hostname.",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: { type: "string", description: "The site UID (from datto_list_sites)" },
              offset: { type: "number", description: "Start at this position in the hostname-sorted list (default 0)", default: 0 },
              max: {
                type: "number",
                description: `Most devices to read in this call (default ${siteHardwareDefaultMax}, max ${siteHardwarePageSize})`,
                default: siteHardwareDefaultMax,
              },
              listVersion: {
                type: "string",
                description:
                  "The listVersion of the result you are continuing from (with its nextOffset). Refuses the call if the site's devices have changed since.",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_get_site_patches",
          description:
            "Get Windows patch installation status across all devices in a site",
          annotations: { readOnlyHint: true },
          inputSchema: {
            type: "object",
            properties: {
              siteUid: {
                type: "string",
                description: "The site UID",
              },
            },
            required: ["siteUid"],
          },
        },
        {
          name: "datto_set_device_udf",
          description:
            "WRITE: sets user-defined fields (UDF1-UDF300) on a device. Only the fields you send change; omitted UDFs keep their current values. An empty string deletes a field. The device is checked first. UDFs listed in this server's DATTO_HIDDEN_UDFS are refused. The result lists which UDFs were set or cleared, not their values. Sent once, never retried; a rate limit returns error_type rate_limited with retry_after_seconds.",
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
          inputSchema: {
            type: "object",
            properties: {
              deviceUid: {
                type: "string",
                description: "The device UID",
              },
              udf: {
                type: "object",
                description:
                  `UDF values keyed udf1 through udf300 (at most ${MAX_UDF_VALUE_LENGTH} characters each), e.g. { "udf3": "Finance" }`,
                additionalProperties: { type: "string" },
              },
            },
            required: ["deviceUid", "udf"],
            additionalProperties: false,
          },
        },
        // datto_move_device is listed only where it is turned on (see moveDeviceEnabled).
      ].filter((tool) => tool.name !== "datto_move_device" || moveDeviceEnabled()),
    };
  });

  // MCP Apps (SEP-1865): the ui:// alert card is static HTML embedded at
  // build time (src/generated/alert-card-html.ts), so it serves identically
  // from stdio, Node HTTP, and the fs-less Cloudflare Workers runtime.
  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return {
      resources: [
        {
          uri: ALERT_CARD_RESOURCE_URI,
          name: "Datto RMM Alert Card",
          description: "Interactive MCP Apps card rendering a Datto RMM alert",
          mimeType: MCP_APP_RESOURCE_MIME,
        },
      ],
    };
  });

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const { uri } = request.params;
    if (uri !== ALERT_CARD_RESOURCE_URI) {
      throw new Error(`Unknown resource: ${uri}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: MCP_APP_RESOURCE_MIME,
          // The card ships neutral; operators brand it at serve time via
          // MCP_BRAND_* env vars (no vars = HTML served unchanged).
          text: applyBrandInjection(ALERT_CARD_HTML, brandFromEnv()),
        },
      ],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    const creds = credentialOverrides ?? getCredentials();

    if (!creds) {
      return {
        content: [
          {
            type: "text",
            text: "Error: No API credentials provided. Please configure your Datto RMM API key and secret via DATTO_API_KEY and DATTO_API_SECRET environment variables.",
          },
        ],
        isError: true,
      };
    }

    const client = createClient(creds);

    // Every branch below returns raw tool output; wrapping happens once,
    // after this IIFE settles, via applyUntrustedContentMarkers — see
    // untrusted-content.ts for why and for which tools.
    const result = await (async (): Promise<ToolResultLike> => {
      try {
      switch (name) {
        case "datto_list_devices": {
          const params = args as { siteUid?: string; max?: number };
          const max = params.max || 50;
          let siteUid = params.siteUid;

          // If no site filter, ask the user if they want to narrow by site
          if (!siteUid) {
            const siteFilter = await elicitSelection(
              "Listing all devices across all sites can return a large result set. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter devices by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          let devices;
          if (siteUid) {
            devices = await collectItems(client.sites.devicesAll(siteUid), max);
          } else {
            devices = await collectItems(client.account.devicesAll(), max);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(redactUdfs(devices ?? [], hiddenUdfKeys()), null, 2) },
            ],
          };
        }

        case "datto_find_device": {
          const {
            hostname,
            siteUid,
            exactMatch = true,
            max = 25,
          } = args as {
            hostname: string;
            siteUid?: string;
            exactMatch?: boolean;
            max?: number;
          };

          if (!hostname?.trim()) {
            return {
              content: [
                { type: "text", text: "Error: hostname must not be empty" },
              ],
              isError: true,
            };
          }

          const devices = await findDevicesByHostname(client, hostname, {
            siteUid,
            exactMatch,
            max,
          });

          // Explicit not-found error instead of an empty success — empty
          // successes invite downstream LLM hallucination.
          if (devices.length === 0) {
            const scope = siteUid ? ` in site ${siteUid}` : "";
            const hint = exactMatch
              ? " Retry with exactMatch: false for partial matching, or verify the hostname with datto_list_devices."
              : " Verify the hostname with datto_list_devices.";
            return {
              content: [
                {
                  type: "text",
                  text: `No devices found matching hostname "${hostname}"${scope}.${hint}`,
                },
              ],
              isError: true,
            };
          }

          return {
            content: [
              {
                type: "text",
                // The matches are a fixed field list with no `udf` today; redact
                // anyway so a field added later cannot expose a hidden UDF.
                text: JSON.stringify(
                  redactUdfs({ count: devices.length, devices }, hiddenUdfKeys()),
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_get_device": {
          const { deviceUid } = args as { deviceUid: string };
          const device = await client.devices.get(deviceUid);
          // UDFs named in DATTO_HIDDEN_UDFS (licence keys, passwords, ...) are hidden.
          return {
            content: [
              { type: "text", text: JSON.stringify(redactUdfs(device ?? {}, hiddenUdfKeys()), null, 2) },
            ],
          };
        }

        case "datto_list_alerts": {
          const params = args as { siteUid?: string; max?: number };
          const max = params.max || 50;
          let siteUid = params.siteUid;

          // If no site filter, ask the user if they want to narrow by site
          if (!siteUid) {
            const siteFilter = await elicitSelection(
              "Listing all open alerts can return many results. Would you like to filter by a specific site?",
              "site",
              [
                { value: "__all__", label: "All sites (no filter)" },
                { value: "__enter__", label: "Enter a site UID manually" },
              ]
            );
            if (siteFilter === "__enter__") {
              const { elicitText } = await import("./utils/elicitation.js");
              const enteredUid = await elicitText(
                "Enter the site UID to filter alerts by.",
                "siteUid",
                "The site UID from Datto RMM"
              );
              if (enteredUid) {
                siteUid = enteredUid;
              }
            }
          }

          let alerts;
          if (siteUid) {
            alerts = await collectItems(client.sites.alertsOpenAll(siteUid), max);
          } else {
            alerts = await collectItems(client.account.alertsOpenAll(), max);
          }

          return {
            content: [
              { type: "text", text: JSON.stringify(alerts ?? [], null, 2) },
            ],
          };
        }

        case "datto_get_alert": {
          const { alertUid } = args as { alertUid: string };
          const alert = await client.alerts.get(alertUid);
          // MCP Apps: attach the normalized payload the ui:// alert card
          // renders from. Best-effort — a null card just means no UI surface.
          const card = buildAlertCard(alert);
          const structuredContent = card ? { ...alert, _card: card } : alert;
          const summary = card
            ? `Alert on ${card.device}: ${card.title} (${card.priority}, ${card.status})`
            : `Alert ${alertUid}: ${alert?.message ?? "no details available"}`;
          return {
            content: [{ type: "text", text: summary }],
            structuredContent: structuredContent ?? {},
          };
        }

        case "datto_resolve_alert": {
          const input = onlyKeys(args, ["alertUid"]);
          const alertUid = requireUid(input.alertUid, "alertUid");
          const result = await dattoApiWrite(
            creds,
            "POST",
            `/v2/alert/${encodeURIComponent(alertUid)}/resolve`
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_list_sites": {
          const params = args as { max?: number };
          const max = params.max || 50;
          const sites = await collectItems(client.account.sitesAll(), max);
          return {
            content: [
              { type: "text", text: JSON.stringify(sites ?? [], null, 2) },
            ],
          };
        }

        case "datto_get_site": {
          const { siteUid } = args as { siteUid: string };
          const site = await client.sites.get(siteUid);
          return {
            content: [{ type: "text", text: JSON.stringify(site, null, 2) }],
          };
        }

        case "datto_list_components": {
          const params = args as { name?: string; max?: number };
          const max = params.max || 50;
          const nameFilter = params.name?.trim().toLowerCase();

          let matches: Component[];
          let totalMatched: number;

          if (nameFilter) {
            // Filter across every page before truncating — otherwise a
            // match on (say) page 5 of the catalogue would be missed just
            // because non-matching components on earlier pages filled max.
            const allMatches: Component[] = [];
            for await (const component of client.account.componentsAll()) {
              if (component.name?.toLowerCase().includes(nameFilter)) {
                allMatches.push(component);
              }
            }
            totalMatched = allMatches.length;
            matches = allMatches.slice(0, max);
          } else {
            matches = await collectItems(client.account.componentsAll(), max);
            totalMatched = matches.length;
          }

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    totalMatched,
                    returned: matches.length,
                    components: matches.map(toComponentMatch),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_run_quickjob": {
          const input = onlyKeys(args, ["deviceUid", "siteUid", "jobName", "componentUid", "variables"]);
          const deviceUid = requireUid(input.deviceUid, "deviceUid");
          const componentUid = requireUid(input.componentUid, "componentUid");
          const jobName = requireJobName(input.jobName);
          const siteUid =
            input.siteUid === undefined ? undefined : requireUid(input.siteUid, "siteUid");

          // Only a component from the account catalogue can run: no free-form
          // script, and every variable must be one it declares.
          const component = await findComponent(client, componentUid);
          const variables = validateQuickJobVariables(input.variables, component as RawComponent);
          const device = await getDeviceForWrite(client, deviceUid);
          // A pre-send check, read as late as possible: Datto's quick-job endpoint takes only
          // the device, so a move between this read and the PUT is not caught.
          if (siteUid && device.siteUid !== siteUid) {
            throw new WriteValidationError(
              `Device ${deviceUid} is not in site ${siteUid}; it is in site ${device.siteUid ?? "unknown"}. Nothing was run.`
            );
          }

          // Public inputSchema keeps `variables` as a friendly key/value map
          // (a nicer calling convention for an LLM) — validateQuickJobVariables
          // converts it to the array of {name, value} pairs the live API
          // requires. See the QuickJobRequestBody comment above for why this
          // nesting exists.
          const jobRequest: QuickJobRequestBody = {
            // Datto records the API account as the job's creator and offers no
            // way to override it, so the caller's identity goes in the name -
            // the one field that reaches the console's activity list. No-op
            // when no gateway supplied one.
            jobName: attributeJobName(jobName, requestContext?.callerUpn),
            jobComponent: { componentUid, variables },
          };

          // Sent once with fetch, not through the SDK: the SDK retries a 5xx,
          // which for a quick job could start it twice (see writes.ts).
          const result = await dattoApiWrite(
            creds,
            "PUT",
            `/v2/device/${encodeURIComponent(deviceUid)}/quickjob`,
            jobRequest
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_move_device": {
          // Off unless the deployment turns it on: refused before anything is read or sent.
          if (!moveDeviceEnabled()) {
            throw new WriteValidationError(
              "datto_move_device is turned off on this server. An administrator can turn it on with " +
                "DATTO_ENABLE_MOVE_DEVICE=true where access to it is limited to admins. Nothing was changed."
            );
          }
          const input = onlyKeys(args, ["deviceUid", "siteUid"]);
          const deviceUid = requireUid(input.deviceUid, "deviceUid");
          const siteUid = requireUid(input.siteUid, "siteUid");
          const device = await getDeviceForWrite(client, deviceUid);
          if (device.siteUid === siteUid) {
            throw new WriteValidationError(
              `Device ${deviceUid} is already in site ${siteUid}. Nothing was changed.`
            );
          }
          let site: { uid?: string; name?: string };
          try {
            site = (await client.sites.get(siteUid)) as { uid?: string; name?: string };
          } catch (error) {
            if (isNotFound(error)) {
              throw new WriteValidationError(`No site with UID ${siteUid}. Nothing was changed.`);
            }
            throw error;
          }
          await dattoApiWrite(
            creds,
            "PUT",
            `/v2/device/${encodeURIComponent(deviceUid)}/site/${encodeURIComponent(siteUid)}`
          );
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    deviceUid,
                    // Where the device was when checked just before the move. Datto's move
                    // response does not say where it came from, so this is an observation,
                    // not a confirmed source.
                    preflightSiteUid: device.siteUid,
                    preflightSiteName: device.siteName,
                    toSiteUid: siteUid,
                    toSiteName: site?.name,
                    note: "preflightSite* is the site the device was in when checked just before the move; Datto does not report the source site.",
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        case "datto_get_job": {
          const { jobUid } = args as { jobUid: string };
          const job = await client.jobs.get(jobUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(job ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_job_components": {
          const { jobUid } = args as { jobUid: string };
          const components = await client.jobs.components(jobUid);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(components ?? [], null, 2),
              },
            ],
          };
        }

        case "datto_get_job_results": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const result = await client.jobs.results(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_get_job_stdout": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stdout = await client.jobs.stdout(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stdout ?? "", null, 2) },
            ],
          };
        }

        case "datto_get_job_stderr": {
          const { jobUid, deviceUid } = args as {
            jobUid: string;
            deviceUid: string;
          };
          const stderr = await client.jobs.stderr(jobUid, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(stderr ?? "", null, 2) },
            ],
          };
        }

        // The activity log is read directly (see device-jobs.ts for why the
        // SDK's activityLogs resource can't be used); per-job outcomes go
        // through the SDK's jobs resource like datto_get_job_results.
        case "datto_list_device_jobs": {
          const { deviceUid, since, until, name: jobName, max } = args as {
            deviceUid: string;
            since?: string;
            until?: string;
            name?: string;
            max?: number;
          };
          const result = await listDeviceJobs(
            creds,
            deviceUid,
            (jobUid) => client.jobs.results(jobUid, deviceUid.trim()),
            { since, until, name: jobName, max }
          );
          return {
            content: [
              { type: "text", text: JSON.stringify(result, null, 2) },
            ],
          };
        }

        case "datto_get_device_audit": {
          const { deviceUid, auditType = "full" } = args as {
            deviceUid: string;
            auditType?: "full" | "software";
          };

          let audit;
          if (auditType === "software") {
            audit = await client.audit.deviceSoftware(deviceUid);
          } else {
            audit = await client.audit.device(deviceUid);
          }

          return {
            content: [
              // Redacted in case the audit embeds the device record and its udf block.
              { type: "text", text: JSON.stringify(redactUdfs(audit ?? {}, hiddenUdfKeys()), null, 2) },
            ],
          };
        }

        // Not wrapped by the SDK yet (see src/patches.ts's header comment) -
        // these two call Datto RMM's v2 patch endpoints directly rather than
        // through `client`.
        case "datto_get_device_patches": {
          const { deviceUid } = args as { deviceUid: string };
          const result = await getDevicePatches(creds, deviceUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_site_hardware": {
          const { siteUid, offset, max, listVersion } = args as {
            siteUid: string;
            offset?: number;
            max?: number;
            listVersion?: unknown;
          };
          if (!siteUid?.trim()) {
            return { content: [{ type: "text", text: "Error: siteUid must not be empty" }], isError: true };
          }
          // DATTO_SITE_HARDWARE_BUDGET_MS / DATTO_SITE_HARDWARE_PAGE_SIZE; a bad value is reported once.
          const config = siteHardwareConfig();
          warnSiteHardwareConfig(config.warnings);
          const result = await siteHardware(
            siteUid,
            {
              // One more than the limit, so a site larger than the limit is reported as truncated.
              listDevices: (signal, beforeSend) =>
                listSiteDevicesPaced(creds, siteUid, SITE_DEVICE_LIST_LIMIT + 1, signal, beforeSend),
              // One attempt per audit (dattoApiGet), not the SDK, whose 5xx retry would
              // ignore a backoff recorded by another call in the meantime. Printers and ESXi
              // hosts have their own audit routes; every other class uses the device audit.
              audit: (deviceUid, beforeSend, deviceClass) =>
                dattoApiGet(creds, `/v2/audit/${auditRouteFor(deviceClass)}/${encodeURIComponent(deviceUid)}`, beforeSend),
            },
            {
              offset,
              max,
              budgetMs: config.budgetMs,
              pageSize: config.pageSize,
              ...(typeof listVersion === "string" && listVersion.trim() ? { listVersion: listVersion.trim() } : {}),
            }
          );
          if (result.listChanged) {
            return {
              content: [{ type: "text", text: `Error: ${result.listChanged.message}

${JSON.stringify(result, null, 2)}` }],
              isError: true,
            };
          }
          if (result.rateLimited) {
            // A rate limit is an error, so callers back off before continuing; the rows read so
            // far are kept after the message.
            return {
              // Error results are not wrapped by applyUntrustedContentMarkers, so the partial rows
              // (device-reported hostnames and audit fields) are wrapped here.
              content: [
                {
                  type: "text",
                  text:
                    `Error: ${result.rateLimited.message}

Partial result:
` +
                    (markersEnabled()
                      ? wrapUntrustedContent("datto_site_hardware", JSON.stringify(result, null, 2))
                      : JSON.stringify(result, null, 2)),
                },
              ],
              isError: true,
              ...(result.rateLimited.retryAfterSeconds !== undefined
                ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: result.rateLimited.retryAfterSeconds } }
                : {}),
            };
          }
          return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
        }

        case "datto_get_site_patches": {
          const { siteUid } = args as { siteUid: string };
          const result = await getSitePatches(creds, siteUid);
          return {
            content: [
              { type: "text", text: JSON.stringify(result ?? {}, null, 2) },
            ],
          };
        }

        case "datto_set_device_udf": {
          const input = onlyKeys(args, ["deviceUid", "udf"]);
          const uid = parseDeviceUid(input.deviceUid);
          const fields = parseUdfFields(input.udf);
          // UDFs listed in DATTO_HIDDEN_UDFS hold secrets: refused (opt-in;
          // unset refuses nothing). Checked before any request is sent.
          refuseHiddenUdfs(fields, hiddenUdfKeys());
          await getDeviceForWrite(client, uid);
          // Sent once with fetch, not the SDK (which retries a 5xx). Datto
          // documents a bare 200 with no body for this endpoint, so confirm
          // from the validated inputs: which UDFs changed, not their values,
          // so values (which may be sensitive) stay out of tool results.
          await dattoApiWrite(creds, "POST", `/v2/device/${encodeURIComponent(uid)}/udf`, fields);
          const keys = Object.keys(fields) as (keyof typeof fields)[];
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    deviceUid: uid,
                    set: keys.filter((k) => fields[k] !== ""),
                    cleared: keys.filter((k) => fields[k] === ""),
                  },
                  null,
                  2
                ),
              },
            ],
          };
        }

        default:
          return {
            content: [{ type: "text", text: `Unknown tool: ${name}` }],
            isError: true,
          };
      }
      } catch (error) {
        // rateLimitDetails makes a 429 / IP block say "HTTP 429" or "HTTP 403"
        // and "Try again in N s." whichever SDK version threw it, and gives
        // the same N as retry_after_seconds on the structured error.
        const { message, retryAfterSeconds } = rateLimitDetails(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          isError: true,
          ...(retryAfterSeconds !== undefined
            ? { structuredContent: { error_type: "rate_limited", retry_after_seconds: retryAfterSeconds } }
            : {}),
        };
      }
    })();

    return applyUntrustedContentMarkers(name, result);
  });

  return server;
}
