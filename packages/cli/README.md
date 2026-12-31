# `@kubik-dev/cli` (`kubik`)

Machine-first CLI for [Kubik](https://kubik.my.id): multi-**Provider** cloud sandbox routing, parallel **Races**, ephemeral **Runs**, and 1h+ stateful **Sessions** across Daytona, Blaxel, InstaBox, Boxd, Luxor, Modal, Vercel Sandbox, Fly.io Sprites, Archil, boat.dev, and Smol Machines. Built for coding agents, CI scripts, and humans who pipe stdout: deterministic JSON on stdout, redacted error output on stderr, and meaningful exit codes.

Zero framework on Node 20+ (`node:util` `parseArgs`), `@kubik-dev/sdk` as the only runtime dependency, and the same optional peer Provider SDKs as the SDK for Standalone mode. The optional peer `modal@^0.12.1` requires Node 22+ (or Bun), and `@vercel/sandbox@^5.4.1` requires Node 22.19+ (does not load under Bun's `undici` shim) when you enable those Providers. The optional peer `disk@^1.22.0` is Archil's SDK and requires Node 22.19+; `disk` is a generic npm name that Archil owns, so pin the version. Daytona, Blaxel, InstaBox, Fly.io Sprites, boat.dev, and Smol Machines use REST adapters built on `fetch`.

## Execution modes

- **Hosted Kubik** (`https://api.kubik.my.id` via `KUBIK_API_KEY`)
- **Self-Hosted Kubik** (any `https://` deployment or loopback `http://` origin via `KUBIK_BASE_URL`)
- **Standalone Mode** (no Kubik control plane required; uses the Providers' REST APIs and optional cloud SDKs, or opt-in Docker Engine)

---

## Installation

```bash
# Run without installing anything (Node >= 20)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli status

# Or install globally
npm i -g @kubik-dev/cli
kubik status

# Standalone Mode with the CLI (Daytona and InstaBox are pure REST)
DAYTONA_API_KEY=dtn_... INSTABOX_API_KEY=ibk_... \
  npx -y -p @kubik-dev/cli \
  kubik run --size small -- python3 -c 'print(2 ** 64)'
```

---

## Remote vs. Standalone

`kubik` selects `remote` when `KUBIK_API_KEY`, `KUBIK_BASE_URL` or `KUBIK_HTTP_URL` is set. Otherwise it selects `standalone` when a cloud Provider is configured or Docker is enabled. Force either mode with `KUBIK_MODE` or `--mode`.

| Variable                            | Default                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `KUBIK_API_KEY`                     | Unset                     | Kubik `kbk_...` API key for Remote mode. Required by `run get`/`run kill`, `race get`, and every `session` subcommand.                                                                                                                                                                                                                                                                                                         |
| `KUBIK_BASE_URL` / `KUBIK_HTTP_URL` | `https://api.kubik.my.id` | Remote Kubik origin. `https://` is required outside loopback (`localhost`, `127.0.0.1`, `::1`); embedded credentials, query strings, and fragments are rejected.                                                                                                                                                                                                                                                               |
| `KUBIK_MODE`                        | Auto                      | `remote` or `standalone`.                                                                                                                                                                                                                                                                                                                                                                                                      |
| `KUBIK_DOCKER_ENABLED`              | Off                       | Set to `1` or `true` to enable Docker in Standalone mode.                                                                                                                                                                                                                                                                                                                                                                      |
| `DOCKER_HOST`                       | Platform default          | Override the Docker Engine endpoint only after opt-in.                                                                                                                                                                                                                                                                                                                                                                         |
| `KUBIK_DOCKER_IMAGE`                | Runtime default           | Override the default image only after opt-in.                                                                                                                                                                                                                                                                                                                                                                                  |
| `KUBIK_ROUTING_POLICY`              | `fastest`                 | Standalone **Routing Policy**: `fastest`, `cheapest`, or `failover_chain`.                                                                                                                                                                                                                                                                                                                                                     |
| `KUBIK_ROUTING_CHAIN`               | Catalog order             | Comma-separated Standalone Provider failover order (`daytona,blaxel,instabox,boxd,luxor,modal,vercel,sprites,archil,boat,smolmachines,docker`).                                                                                                                                                                                                                                                                                |
| `KUBIK_QUICK_FALLBACK_MS`           | `2000`                    | Standalone `failover_chain` boot stall deadline in ms.                                                                                                                                                                                                                                                                                                                                                                         |
| `KUBIK_DEFAULT_TIMEOUT_SECONDS`     | Unset                     | Default `--timeout-seconds` for `kubik run` when the flag is omitted.                                                                                                                                                                                                                                                                                                                                                          |
| Provider keys                       | Unset                     | Standalone credentials: `DAYTONA_API_KEY`, `BL_API_KEY` + `BL_WORKSPACE`, `INSTABOX_API_KEY`, `BOXD_API_KEY` (+ `BOXD_REGION`), `LUXOR_API_KEY`, `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` (+ `MODAL_ENVIRONMENT`), `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` (all three required together), `SPRITES_TOKEN`, `ARCHIL_API_KEY` + `ARCHIL_REGION` (both required together), `BOAT_API_KEY`, and `SMOL_CLOUD_TOKEN`. |

### boat.dev

Use `BOAT_API_KEY` in Standalone mode for Runs and `KUBIK_BYOK_BOAT_API_KEY` in Remote mode for BYOK Runs and Sessions. A deployment with `BOAT_API_KEY` on Convex supports shared Remote Runs, Races and Sessions on boat.dev.

### Local Docker

For trusted workloads, start Docker Engine and use the installed CLI. No cloud key or extra Provider package is required.

```bash
export KUBIK_MODE=standalone KUBIK_DOCKER_ENABLED=1
kubik providers
kubik plan run --provider docker 'echo hello'
kubik run --provider docker -- echo hello
```

Docker runs containers sharing the Engine host kernel without VM isolation. Pin `--provider docker` to prevent cloud failover. Docker reports `kind: "local"` and `$0` at every size. It can join a Race with another configured Provider. Session Plans can request OCI Custom Images, but Docker has no Preview URLs. All `kubik session` commands require Remote mode.

Hosted Kubik omits Docker. Self-hosted operators can enable it on the server. There is no Docker BYOK header.

### Explicit Remote BYOK (`KUBIK_BYOK_*`)

Ambient Provider keys are never forwarded to a Remote deployment unless you explicitly allow it. In Remote mode, BYOK covers **Runs**, **Sessions** and their **Plans**; **Races** use the deployment's shared keys and limits. A BYOK **Run** uses only the **Providers** your keys unlock and rejects `--no-wait`, because Kubik never stores BYOK credentials ([Security & self-hosting](https://kubik.my.id/docs/security)).

| Variable                                                                                 | Purpose                                                                                    |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `KUBIK_BYOK_DAYTONA_API_KEY`                                                             | Daytona credential                                                                         |
| `KUBIK_BYOK_BL_API_KEY` + `KUBIK_BYOK_BL_WORKSPACE`                                      | Blaxel credential pair (both must be set together)                                         |
| `KUBIK_BYOK_INSTABOX_API_KEY`                                                            | InstaBox credential                                                                        |
| `KUBIK_BYOK_BOXD_API_KEY` (+ `KUBIK_BYOK_BOXD_REGION`)                                   | Boxd credential (a region requires the key)                                                |
| `KUBIK_BYOK_LUXOR_API_KEY`                                                               | Luxor credential                                                                           |
| `KUBIK_BYOK_MODAL_TOKEN_ID` + `KUBIK_BYOK_MODAL_TOKEN_SECRET`                            | Modal credential pair (both must be set together; optional `KUBIK_BYOK_MODAL_ENVIRONMENT`) |
| `KUBIK_BYOK_VERCEL_TOKEN` + `KUBIK_BYOK_VERCEL_TEAM_ID` + `KUBIK_BYOK_VERCEL_PROJECT_ID` | Vercel Sandbox credential triple (all three must be set together)                          |
| `KUBIK_BYOK_SPRITES_KEY`                                                                 | Fly.io Sprites organization token                                                          |
| `KUBIK_BYOK_ARCHIL_KEY` + `KUBIK_BYOK_ARCHIL_REGION`                                     | Archil credential pair (both must be set together; the key is bound to its region)         |
| `KUBIK_BYOK_BOAT_API_KEY`                                                                | boat.dev credential                                                                        |
| `KUBIK_BYOK_SMOLMACHINES_API_KEY`                                                        | Smol Machines credential                                                                   |
| `KUBIK_REMOTE_BYOK`                                                                      | Set `true` to forward ambient `DAYTONA_API_KEY`-style vars when `KUBIK_BYOK_*` is unset    |

---

## Commands

### `kubik status [--check]`

Verifies credentials, Provider readiness, and a dry **Plan** (`kind: "run"`) without creating a sandbox. `--check` exits `1` when the environment is not ready.

```bash
kubik status --check --json
```

### `kubik providers`

Lists **Providers** with health, median boot/exec latency, hourly USD, **Sandbox Sizes**, image kind, and capabilities.

```bash
kubik providers --json
```

### `kubik plan <run|race|session> [command]`

Read-only **Plan**: prints placement, fallbacks, estimated cost, and the per-**Provider** `walk`. Exits `0` when `plan.ok` is `true` and `1` when it is `false`, while still printing the full **Plan** payload to stdout.

```bash
kubik plan race --providers daytona,luxor --size large 'bun test'
kubik plan session --image ubuntu:24.04 --ttl 3600
```

Flags: `--provider`, `--policy`, `--size`, `--image`, `--runtime`, `--require`, `--providers` (race plans), `--ttl`/`--ttl-seconds` (session plans), `--timeout-seconds`, `--byok` (assert Remote BYOK credentials for run or session plans).

For `run` and `session` plans, configured Remote BYOK credentials (`KUBIK_BYOK_*` or `KUBIK_REMOTE_BYOK=true`) are sent automatically. `--byok` makes that requirement explicit and fails with `no_credentials` when no Remote BYOK credentials are configured. Race plans never send BYOK credentials.

### `kubik run [flags] <command...>`

Executes an ephemeral **Run**, streams stdout/stderr live, and cancels via `killRun` on `SIGINT`/`SIGTERM`. Exits with the sandbox command's exit code (`1` on failed, killed, or timed_out Runs; `0` with `--no-wait`).

```bash
kubik run --size large --require background -- python3 -c 'print(sum(range(10**8)))'

# Escape leading `get`/`kill` words with `--`
kubik run -- getent hosts example.com
```

Flags: `--provider`, `--policy`, `--size`, `--runtime`, `--require`, `--timeout-seconds`, `--idempotency-key`, `--visibility`, `--no-wait`, `--wait-timeout-ms`.

Configured Remote BYOK credentials are sent automatically. The **Run** then executes inside one request: output prints when it ends, `--no-wait` fails with `bad_request`, and `SIGINT`/`SIGTERM` cancels the request without a `killRun`, so the sandbox may run until its timeout.

`kubik run get <runId>` inspects and `kubik run kill <runId>` cancels an earlier **Run** (Remote mode).

### `kubik race [flags] <command...>`

Runs the same command on 2 to 4 distinct **Providers** in parallel and prints a side-by-side lane summary with Fastest and Cheapest winners.

```bash
kubik race --providers daytona,instabox 'python3 -c "print(2 ** 64)"'
```

Flags: `--providers` (2 to 4, repeatable or comma-separated), `--size`, `--runtime`, `--require`, `--timeout-seconds`, `--idempotency-key`, `--visibility`, `--no-wait`, `--wait-timeout-ms`. `kubik race get <raceId>` inspects an earlier **Race** (Remote mode).

### `kubik session <subcommand>`

Stateful **Sessions** backed by a single **Sandbox Lease** across commands, file transfers, and **Preview URLs** until closed, killed, or reaped on TTL expiry.

| Subcommand                                      | Purpose                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `create`                                        | Create a **Session** (`--provider`, `--policy`, `--size`, `--image`, `--require`, `--ttl`, `--visibility`, `--idempotency-key`, `--env KEY=VAL`, `--secret-env KEY`, `--no-wait`, `--wait-timeout-ms`) |
| `list`                                          | List **Sessions** (`--status`, `--limit`)                                                                                                                                                              |
| `get <sessionId>`                               | **Session** details (provider, status, size, image, TTL, cost, leases, `envNames`, `secretNames`)                                                                                                      |
| `exec <sessionId> <command...>`                 | Foreground **Session Command** (`--cwd`, `--timeout-seconds`, `--env KEY=VAL`, `--secret-env KEY`); exits with the command's exit code                                                                 |
| `start <sessionId> <command...>`                | Detached **Session Command** (`--cwd`, `--idempotency-key`, `--env KEY=VAL`, `--secret-env KEY`)                                                                                                       |
| `cmd <get\|wait\|kill> <sessionId> <commandId>` | Inspect, stream, or cancel a detached **Session Command** (`--wait-timeout-ms` on `wait`)                                                                                                              |
| `preview <sessionId> <port>`                    | **Preview URL** for a listening port (`--access auto\|public\|signed`, `--ttl`)                                                                                                                        |
| `read <sessionId> <path>`                       | Read a file (`--out <localPath>`, `--max-bytes <n>`)                                                                                                                                                   |
| `write <sessionId> <path>`                      | Write a file (`--in <localPath>` or piped stdin, up to 25 MiB)                                                                                                                                         |
| `renew <sessionId>`                             | Extend TTL (`--ttl <seconds>`, required)                                                                                                                                                               |
| `close <sessionId>`                             | Clean close and teardown                                                                                                                                                                               |
| `kill <sessionId>`                              | Force-kill                                                                                                                                                                                             |

```bash
# Create, work inside, and tear down a Session (operator key or KUBIK_BYOK_* credentials)
SESSION_ID=$(kubik session create --provider instabox --ttl 3600 --json | jq -r '.session._id')
kubik session write "$SESSION_ID" /tmp/hello.txt --in ./hello.txt
kubik session exec "$SESSION_ID" 'cat /tmp/hello.txt'
kubik session preview "$SESSION_ID" 3000
kubik session close "$SESSION_ID"
```

> Write files and working directories under `/tmp/...` (for example `/tmp/app`), because Providers such as InstaBox run machines as non-root `uid=1000(user)`.

`session preview` prints the raw HTTPS **Preview URL** intact on success (in human and `--json` mode) so signed links stay usable; every error path still redacts tokens. Treat signed URLs as credentials ([Preview URLs](https://kubik.my.id/docs/sessions)).

> **Multi-process attach requires Remote mode:** `run get`/`run kill`, `race get`, and every `session` subcommand track state in the Kubik control plane, so Standalone mode fails them with `unsupported_in_standalone` and an actionable hint.

### Session env & secrets flags

`kubik session create`, `exec` and `start` accept repeatable `--env KEY=VAL` pairs for non-secret variables and `--secret-env KEY` for credentials. `--secret-env` reads the value from the process environment (`io.env[KEY]`), so secret values never appear in argv or shell history; passing `--secret-env KEY=VAL` is rejected with `bad_request` and a hint explaining the env-ref-only rule, and a missing `KEY` in the process environment fails with `bad_request` naming the missing variable. Secret values read via `--secret-env` are also appended to the CLI's redaction list for stream and error output. The same validation as the SDK applies: names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`, reserved names (`LD_PRELOAD`, `BASH_ENV`, `ENV`, `IFS`, `DYLD_*`, `KUBIK_*` and others) are rejected, and the combined payload is capped at 64 variables and 64 KiB. Only variable names (`envNames`, `secretNames`) are persisted; values never are.

```bash
# Non-secret vars inline, secrets from the process environment
export DB_PASSWORD='s3cret'
kubik session create --env NODE_ENV=production --secret-env DB_PASSWORD --ttl 3600
kubik session exec "$SESSION_ID" --env EXTRA=1 --secret-env DB_PASSWORD -- 'echo $NODE_ENV'
```

---

## Machine-first `--json` contract

- `--json` on non-streaming commands prints exactly one JSON object to stdout: `{ "ok": true, ... }`.
- `--json` on `kubik run` (and `session cmd wait`) emits JSON Lines to stdout: `started` (Runs only), one `log` record per output chunk, and a final `summary`.
- Every failure in `--json` mode writes a redacted JSON error envelope line to **stderr** and exits non-zero (in Standalone mode, plain-text shutdown waiting lines, leftover warnings, and redacted SDK cleanup diagnostics may also appear on stderr alongside that JSON error line; stdout always stays pure JSON or JSONL):

```json
{
  "ok": false,
  "error": {
    "code": "no_credentials",
    "message": "No Kubik credentials are configured for Remote or Standalone mode.",
    "httpStatus": null,
    "retryable": false,
    "hint": "Set KUBIK_API_KEY for Remote mode. For Standalone mode, set Provider keys or KUBIK_DOCKER_ENABLED=1 for a local container (not a VM) sharing the host kernel."
  }
}
```

- Human mode prints a compact `kubik: error <code>: <message>` line plus a `hint:` line to stderr; stdout stays parseable in both modes.

```bash
# Stream a Run as JSONL and keep only the summary
kubik run --json -- bun test | jq -c 'select(.type == "summary")'
```

## Standalone shutdown and late cleanups

In Standalone mode (except `--no-wait` submits), the CLI calls `client.closeAll()` on exit with a 30-second shared bound for teardown and failed-create recovery. If failed-create recovery or a detached late-create delete (such as a slow Archil or Daytona create) is still pending after those 30 seconds:

- The CLI writes one waiting line to stderr (`kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)`, pluralised when multiple are pending) and waits up to a second 120-second bound via `client.waitForPendingCleanups()`, exiting early as soon as every cleanup settles.
- Pressing Ctrl-C (`SIGINT`) or sending `SIGTERM` during that wait skips straight to the final warning and exits cleanly without killing the process before printing the warning.
- Any cleanup that is still unconfirmed after the wait (or that already finished incomplete before `closeAll()` returned) is named on stderr with its Provider and redacted sandbox name or id, pointing to the Provider dashboard (for example, `kubik: warning: archil sandbox kubik-abc123 may still exist; delete it in the Archil dashboard`).
- Under `--json`, stdout stays strictly the JSON result; the waiting line and warnings go to stderr only. Remote mode does not run this extra shutdown wait.

## Exit codes

| Code  | Meaning                                                                                                        |
| ----- | -------------------------------------------------------------------------------------------------------------- |
| `0`   | Success (`--no-wait` submits, `status` ready, `plan` with `ok: true`)                                          |
| `1`   | Any error envelope, `plan` with `ok: false`, `status --check` not ready, or a failed, killed, or timed_out Run |
| `n`   | `kubik run` and `kubik session exec` exit with the sandbox command's own exit code on success                  |
| `130` | Interrupted by `SIGINT` (best-effort kill already requested)                                                   |
| `143` | Interrupted by `SIGTERM` (best-effort kill already requested)                                                  |

## Error codes (closed set)

`bad_request`, `unauthenticated`, `forbidden`, `not_found`, `conflict`, `payload_too_large`, `rate_limited`, `capabilities_unsupported`, `size_unsupported`, `image_unsupported`, `preview_unsupported`, `no_eligible_provider`, `provider_setup_error`, `all_providers_failed`, `timeout`, `aborted`, `no_credentials`, `untrusted_host`, `unsupported_in_standalone`, `network`, `server_error`.

## Security boundaries

- **Secrets never come from argv:** there is no `--api-key` flag; credentials are read from environment variables only.
- **Redacted stderr, always:** error text redacts `kbk_*`, `dtn_*`, `bl_*`, `ibk_*`, `bxd_*`, `lx_*`, `tk_*`, `vcp_*`, `vci_*`, `vca_*`, `vcr_*`, `vck_*` key prefixes, `fm2_*` Fly tokens (bare and behind a `FlyV1` scheme), length-guarded Archil `key-*` and boat.dev `boat_*` keys, `smk_*` Smol Machines keys, `X-Kubik-Boat-Key`, `X-Kubik-Smolmachines-Key`, Smol Machines signed port links, Modal `ak-`/`as-` token pairs, Vercel, Fly.io Sprites and Archil BYOK headers, Archil `X-Archil-Token` port tokens, `Bearer` tokens, and preview tokens (headers, query params, and host-embedded subdomain tokens).
- **Strict Remote origins:** non-loopback `KUBIK_BASE_URL` must use `https://` and must not embed credentials, query strings, or fragments.
- **Explicit Remote BYOK:** ambient Provider keys are forwarded to a Remote deployment only via `KUBIK_BYOK_*` or `KUBIK_REMOTE_BYOK=true`.

## License

Apache-2.0
