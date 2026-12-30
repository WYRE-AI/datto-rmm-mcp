# Datto RMM MCP Server

MCP server for Datto RMM, enabling Claude to interact with your Datto RMM account.

## One-Click Deployment

> [!IMPORTANT]
> **Before you click:** this server depends on `@wyre-ai/node-datto-rmm`,
> which is hosted on the **GitHub Packages** npm registry. GitHub Packages has no
> anonymous access — even though the package is public, every `npm install` needs a
> token. The cloud builder runs `npm install` for you, so you must give it one, or
> the build fails with `npm error 401 Unauthorized ... npm.pkg.github.com`.
>
> 1. Create a GitHub **Personal Access Token** with the `read:packages` scope
>    ([classic token](https://github.com/settings/tokens/new?scopes=read:packages&description=datto-rmm-mcp%20deploy)).
>    Any GitHub account works — you do **not** need to be a member of the
>    `wyre-technology` org to read its public packages.
> 2. Add it as a build variable when prompted by the deploy flow:
>    - **Cloudflare Workers** → set a build variable named **`NODE_AUTH_TOKEN`** to your PAT
>      (Workers → Settings → Build → Variables and Secrets).
>    - **DigitalOcean App Platform** → set an encrypted env var named **`GITHUB_TOKEN`**
>      with scope **Build Time** to your PAT (the `.do/deploy.template.yaml` already declares it).
>      Also set a runtime secret **`CONDUIT_S2S_SECRET`** (`openssl rand -hex 32`).
>      HTTP exits if that value is missing or a known placeholder.

[![Deploy to DO](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/WYRE-AI/datto-rmm-mcp/tree/main)

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/WYRE-AI/datto-rmm-mcp)

> [!NOTE]
> The DigitalOcean target builds the full Docker image and runs the complete MCP
> server over HTTP — this is the recommended path for operators. This repo has no
> Cloudflare Workers entrypoint (`src/worker.ts`), so the Workers button is not a
> supported target yet; prefer DigitalOcean or the prebuilt container image
> (`ghcr.io/wyre-ai/datto-rmm-mcp`).

## Features

- **Device Management**: List, search, and get details for devices
- **Alert Management**: View and resolve alerts
- **Interactive Alert Card (MCP Apps)**: `datto_get_alert` renders as an interactive card in MCP Apps hosts (Claude Desktop/web) with an in-card "Resolve alert" round-trip; neutral by default, brandable via `window.__BRAND__` injection or `MCP_BRAND_*` env vars; plain-JSON behavior is unchanged in other hosts
- **Site Management**: List and view site details
- **Quick Jobs**: Run quick jobs on devices
- **Audit Data**: Retrieve full device audit or software inventory

## Installation

### Via MCP Gateway (Recommended)

This server is designed to work with the [MCP Gateway](https://github.com/wyre-technology/mcp-gateway) which handles authentication and credential management.

On HTTP, the gateway proves it is the caller with `X-Gateway-S2S`. The value is `t=<unix seconds>,v1=<hex hmac-sha256>`. The MAC is HMAC-SHA256 over the ASCII string `t=<unix seconds>` (the same prefix that appears in the header), keyed with `CONDUIT_S2S_SECRET`. The timestamp must be within 300 seconds of the server clock. A missing or invalid header is `401`. The secret is never written to logs.

#### Attributing jobs to the end user

Datto RMM records the API account that created a job and offers no way to
override it, so on a shared service account every quick job in the console
reads as the integration rather than the person who asked for it.

If the gateway sends an `X-Mcp-User-Upn` header, that identity is appended to
the job name, which is the only field that reaches the console's activity
list:

```
Restart Service [someone@example.com]
```

**Only honoured when `AUTH_MODE=gateway`.** Without a gateway in front, the
header is whatever the caller chose to send, so attributing a job to it would
look authoritative while being self-declared. It is advisory labelling in
either case and never affects authorization. Brackets and control characters
are stripped from the value, and it is length-capped, so the suffix cannot be
forged or made to corrupt the name.

### Local Development

This server's `@wyre-technology/*` dependencies live on the **GitHub Packages** npm
registry, which requires a token even for public packages. Authenticate once, then install:

```bash
# Authenticate npm to GitHub Packages (token needs the read:packages scope)
export NODE_AUTH_TOKEN=$(gh auth token)   # or a PAT with read:packages

npm install
npm run build
npm start
```

The repo's `.npmrc` already points the `@wyre-technology` scope at GitHub Packages and
reads the token from `NODE_AUTH_TOKEN`, so no further config is needed.

## Configuration

Copy [`.env.example`](.env.example). Stdio and `AUTH_MODE=env` read vendor credentials from the environment. Gateway mode does not.

| Variable | Required | Description |
|----------|----------|-------------|
| `DATTO_API_KEY` | For stdio and `AUTH_MODE=env` | Datto RMM API key |
| `DATTO_API_SECRET` | For stdio and `AUTH_MODE=env` | Datto RMM API secret |
| `DATTO_PLATFORM` | No | API platform: `pinotage`, `merlot`, `concord` (default), `vidal`, `zinfandel`, or `syrah` |
| `DATTO_HIDDEN_UDFS` | No | User-defined fields to hide in every tool result, comma separated (example: `3,4,28`). Each listed UDF that has a value shows as `[hidden]`, so licence keys or passwords kept in UDFs are not handed to callers, and `datto_set_device_udf` refuses to write a listed UDF. In free text (alert messages, job output, error text) a value is hidden where the text names its UDF, such as `udf3=value`; a script that prints the bare value still shows it. An entry that is not a number from 1 to 300 stops every tool until it is fixed. Unset hides and refuses nothing |
| `DATTO_SITE_HARDWARE_BUDGET_MS` | No | Time budget in milliseconds for one `datto_site_hardware` call (default `20000`, allowed `1000`-`300000`). If it runs out after the site's device list has been read, the call returns the devices audited so far and a `nextOffset` to continue from. If it runs out while the device list is still being read, or before a single audit has been read, the call returns an error with no `nextOffset` (nothing was audited and there is nothing to continue from; the second case is also logged to stderr); raise the budget if your MCP client or gateway allows longer tool calls. Lower it only if the client times out the tool call first, knowing that a lower budget makes a listing timeout more likely on large sites. A value that is not a whole number is ignored and one out of range is clamped, with a warning on stderr |
| `DATTO_ENABLE_MOVE_DEVICE` | No | Set to `true` to offer `datto_move_device`. Unset, the tool is not listed and a call is refused. This server cannot tell an admin caller from any other caller it admits, so turn it on only where your gateway limits the tool to admins, or for a trusted stdio user. With Docker Compose, set it in the project `.env`: `docker-compose.yml` forwards only this variable (default `false`), never the whole `.env` |
| `DATTO_SITE_HARDWARE_PAGE_SIZE` | No | Most devices one `datto_site_hardware` call reads (default `100`, allowed `1`-`250`, the Datto RMM API page limit). The tool's `max` argument is capped at this, and its default (50) is lowered to it. Invalid values are handled as for the budget |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http` |
| `AUTH_MODE` | No | `env` (image default) or `gateway` (Compose default). Gateway mode requires `X-Datto-API-Key` and `X-Datto-API-Secret` on each `/mcp` request and never falls back to `DATTO_*`. `env` uses those variables only after S2S auth succeeds. |
| `CONDUIT_S2S_SECRET` | Yes for HTTP | Service-to-service secret. The HTTP server logs an error and exits non-zero when this is empty or a known placeholder (`changeme`, `placeholder`, `your-s2s-secret`, `replace-with-a-real-secret`, and the other example values in code). Compose will not start without it. Never commit a real value. Generate one with `openssl rand -hex 32`. |
| `MCP_ALLOW_INSECURE_DEV` | No | Set to exactly `1` only for local development to start HTTP without `CONDUIT_S2S_SECRET`. The process logs a warning and does not enforce `X-Gateway-S2S`. The listener is forced to `127.0.0.1`. A non-loopback `MCP_HTTP_HOST` (including `0.0.0.0`) refuses to start. A known placeholder still refuses to start; unset the secret to use this bypass. |
| `MCP_HTTP_HOST` | No | Bind address when `MCP_TRANSPORT=http`. With a real `CONDUIT_S2S_SECRET`, this is honored and defaults to `0.0.0.0` when unset, so container deploys stay unchanged. The container image sets `0.0.0.0`. |
| `MCP_HTTP_PORT` | No | HTTP port. Defaults to `8080`. |

`/health` stays unauthenticated and does not read credentials. The stdio transport does not use `CONDUIT_S2S_SECRET`.

When used with the MCP Gateway in single-tenant `AUTH_MODE=env`, credentials may also be injected via `X_API_KEY` and `X_API_SECRET` environment variables. That path still requires a valid `X-Gateway-S2S` header on HTTP.

### HTTP authentication

With `MCP_TRANSPORT=http` and `CONDUIT_S2S_SECRET` set, every `/mcp` request must include `X-Gateway-S2S: t=<unix seconds>,v1=<hex hmac-sha256 of the string t=...>`. A missing or invalid header returns 401 before any vendor credential is read.

In `AUTH_MODE=gateway`, `/mcp` also requires `X-Datto-API-Key` and `X-Datto-API-Secret` (`X-Datto-Platform` is optional). Those headers are the only credential source for that request. A request missing them returns 401 and does not fall back to `DATTO_API_KEY` / `DATTO_API_SECRET`.

### Platform Selection

Datto RMM uses regional API endpoints. Select the platform that matches your account:

| Platform | Region/Description |
|----------|-------------------|
| `pinotage` | South Africa |
| `merlot` | Europe |
| `concord` | US East (default) |
| `vidal` | Canada |
| `zinfandel` | US West |
| `syrah` | Australia |

## Available Tools

Tools that only read data from Datto RMM carry `annotations: { readOnlyHint: true }`
in their `tools/list` definition. Clients that support this MCP hint (e.g.
Microsoft 365 Copilot / Copilot Studio) can use it to skip the per-call
confirmation prompt for those tools. Tools that create, update, resolve, or
run anything are never annotated as read-only.

The write tools (`datto_resolve_alert`, `datto_run_quickjob`, `datto_set_device_udf`,
`datto_move_device`) carry `readOnlyHint: false` plus `destructiveHint`, `idempotentHint`
and `openWorldHint`, so MCP clients and gateways can gate writes, for example behind a
confirmation. `destructiveHint` is `true` for all four: none of them is only additive
(resolving an alert cannot be undone from the API, and a UDF write overwrites or clears
the existing value). Their arguments are checked before anything is sent, unknown arguments are
refused, and each write is sent to Datto exactly once: a 429, an IP block, a 5xx or a 401
is never retried. A rate limit returns
`structuredContent: { error_type: "rate_limited", retry_after_seconds }`.

| Tool | Description | Read-only |
|------|-------------|-----------|
| `datto_list_devices` | List devices with optional site filter | Yes |
| `datto_find_device` | Find a device by hostname (exact or partial match) and resolve its UID | Yes |
| `datto_get_device` | Get device details by UID | Yes |
| `datto_list_alerts` | List open alerts with optional site filter | Yes |
| `datto_get_alert` | Get alert details by UID (renders as an interactive card in MCP Apps hosts) | Yes |
| `datto_resolve_alert` | Resolve an alert (write, sent once) | No |
| `datto_list_sites` | List all sites | Yes |
| `datto_get_site` | Get site details | Yes |
| `datto_list_components` | List components (find a componentUid and its expected `variables` for datto_run_quickjob), optionally by name substring | Yes |
| `datto_run_quickjob` | Run an existing component on a device as a quick job (write). Only components in the account catalogue, only the variables they declare; optional `siteUid` must match the device when it is checked just before the job is sent (Datto's quick-job request carries no site, so a move in between is not caught). Returns a job UID for use with the job tools below | No |
| `datto_get_job` | Get status/details for a quick job by UID | Yes |
| `datto_get_job_components` | Get the components that make up a quick job | Yes |
| `datto_get_job_results` | Get a quick job's result for a specific device | Yes |
| `datto_get_job_stdout` | Get a quick job's captured stdout for a specific device | Yes |
| `datto_get_job_stderr` | Get a quick job's captured stderr for a specific device | Yes |
| `datto_list_device_jobs` | List recent job runs on a device (newest first, optional date window and name filter) to find a job UID for the job tools above. Needs the API user's Audit: View permission | Yes |
| `datto_get_device_audit` | Get device audit data (full or software only) | Yes |
| `datto_get_device_patches` | Get Windows patch installation status for a device | Yes |
| `datto_site_hardware` | Manufacturer, model and serial number of the devices in one site (reads each device audit, paced for the rate limit; up to 100 devices or 20 s per call by default, see `DATTO_SITE_HARDWARE_*`; continue with `nextOffset` and `listVersion`; a continuation is refused if the site's devices changed in between) | Yes |
| `datto_get_site_patches` | Get Windows patch installation status across all devices in a site | Yes |
| `datto_set_device_udf` | Set user-defined fields (udf1-udf300) on a device (write). Checks the device first, refuses UDFs listed in `DATTO_HIDDEN_UDFS`, and reports which UDFs were set or cleared without echoing the values | No |
| `datto_move_device` | Move a device to another site (admin write). Off unless `DATTO_ENABLE_MOVE_DEVICE=true`; checks the device and the target site first | No |

## Docker

### Use the prebuilt image (no build, no token)

The image listens on `0.0.0.0` inside the container (`MCP_HTTP_HOST`) and defaults to `AUTH_MODE=env`. Publish the port on loopback and pass the S2S secret. HTTP refuses to start when `CONDUIT_S2S_SECRET` is empty or a known placeholder.

```bash
docker pull ghcr.io/wyre-ai/datto-rmm-mcp:latest

docker run \
  -e CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" \
  -e DATTO_API_KEY=xxx \
  -e DATTO_API_SECRET=xxx \
  -e DATTO_PLATFORM=concord \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/wyre-ai/datto-rmm-mcp:latest
```

The image is public and pulls anonymously, so this path needs no GitHub token at all.

Gateway mode does not read those vendor variables. Credentials arrive on each request, and the request must also carry `X-Gateway-S2S` signed with `CONDUIT_S2S_SECRET`:

```bash
docker run \
  -e CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" \
  -e AUTH_MODE=gateway \
  -p 127.0.0.1:8080:8080 \
  ghcr.io/wyre-ai/datto-rmm-mcp:latest
```

Compose refuses to start when `CONDUIT_S2S_SECRET` is unset, sets `AUTH_MODE=gateway`, does not inject `DATTO_API_KEY` or `DATTO_API_SECRET`, and publishes `127.0.0.1:8080:8080`:

```bash
CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" docker compose up
```

### Build from source

The build installs `@wyre-ai/node-datto-rmm` from GitHub Packages, which
requires a token even though the package is public (see
[One-Click Deployment](#one-click-deployment)). The `Dockerfile` takes it as the
`GITHUB_TOKEN` build arg — omit it and the build fails at `npm ci` with
`npm error 401 Unauthorized ... npm.pkg.github.com`:

```bash
docker build --build-arg GITHUB_TOKEN=$(gh auth token) -t datto-rmm-mcp .

docker run \
  -e CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" \
  -e DATTO_API_KEY=xxx \
  -e DATTO_API_SECRET=xxx \
  -e DATTO_PLATFORM=concord \
  -p 127.0.0.1:8080:8080 \
  datto-rmm-mcp
```

The token is written to a temporary `.npmrc` that is deleted in the same layer, so
it is never baked into the image.

> [!NOTE]
> The image defaults to `MCP_TRANSPORT=http` on port 8080. Publish it on loopback
> (`-p 127.0.0.1:8080:8080`) unless a proxy sits in front. Health check:
> `curl http://127.0.0.1:8080/health` (no credentials). HTTP will not start until
> `CONDUIT_S2S_SECRET` is a real secret.

Local HTTP without a secret is development-only. It binds `127.0.0.1` and logs a warning. A non-loopback `MCP_HTTP_HOST` makes startup exit:

```bash
MCP_TRANSPORT=http MCP_ALLOW_INSECURE_DEV=1 npm start
```

## License

Apache-2.0
