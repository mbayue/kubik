# Session env and secrets use a zero-persistence names-record pattern

Sessions and Session Commands accept environment variables (`env`) and sensitive credentials (`secrets`) from the SDK, MCP and CLI in Remote and Standalone modes. Secret values must never be recoverable from Kubik's own storage: not from Convex tables, not from `_scheduled_functions`, not from `sessionLogs`, not from HTTP responses, and not from Sentry. This extends the [ADR-0003](0003-zero-login-public-demo-with-session-byok-and-budget-guardrails.md) zero-persistence boundary from BYOK provider credentials to caller-supplied session variables.

## Decision

Convex persists only names. The `sessions` and `sessionCommands` tables store `envNames` and `secretNames` (sorted string arrays) plus an internal `envHash` (SHA-256 hex digest of the canonical sorted `env` + `secrets` payload). No table ever stores a raw value, and the `envHash` is stripped at every public boundary (`toPublicSession`, `toPublicSessionCommand`, and the HTTP sanitizers), so responses expose names only. Replaying an `Idempotency-Key` with a different `env`/`secrets` payload fails with `409 idempotency_conflict` by comparing the stored `envHash`, without ever needing the values.

Values live in two places only: in memory for the duration of one Node action call, and inside the guest sandbox under `/tmp/.kubik`.

## Guest layout

- `/tmp/.kubik` is created with `mkdir -p` and `chmod 700` before any file bytes are written.
- `/tmp/.kubik/env.sh` (`chmod 600`) holds POSIX `export NAME='value'` entries for every Session `env` and `secrets` variable, with single-quoted literal escaping so newlines, `$`, backticks, spaces and UTF-8 bytes survive verbatim.
- `/tmp/.kubik/secret-names.json` (`chmod 600`) lists only the Session secret names as a sorted JSON array.
- Detached commands with per-command `secrets` additionally get `/tmp/.kubik/cmd-<safeCommandId>.secrets.json` (`chmod 600`), written before the command starts so later polls can recover those values in memory. The file is removed best-effort when the command reaches a terminal status (`exited`, `lost`), is killed, or fails adoption.

`bootSession` writes the session files after sandbox creation and image verification, before the Session is marked ready; a write failure kills that sandbox and is classified as an `infra` failure so routing fails over. Every command is wrapped by `wrapCommandWithEnv`, which sources `/tmp/.kubik/env.sh` when readable and then applies per-command exports, in the same shell so positional parameters, `cwd` and exit codes are preserved.

## Reconnect recovery and redaction

Convex actions are stateless across invocations, so every tick that redacts output must first recover the secret values it should scrub. `recoverSessionSecrets` reads the guest files via `handle.readFile` (capped at twice the payload limit) and parses `env.sh` with a single-quote state machine, returning values only in memory. `execInSession` and `pollSessionCommand` merge the recovered values with BYOK credentials and per-command secrets into `redactStreamText` for stdout, stderr, error messages and Sentry reports, and detached poll ticks recover session plus per-command secrets the same way. If user code inside the guest deletes `/tmp/.kubik`, recovery degrades gracefully to an empty list and redaction falls back to the other secret sources.

Error paths scrub before persisting: messages stored on `sessions` and `sessionCommands`, and every `reportBackendError` event, are redacted with the in-scope secret values, and the error object passed to Sentry is copied with its message and stack scrubbed. HTTP error responses reuse the existing `mapConvexErrorToResponse` redaction on top of messages that were already scrubbed at the source.

## Why one-shot Runs are excluded

Runs execute asynchronously through `ctx.scheduler.runAfter`, and Convex persists scheduled function arguments in `_scheduled_functions`. Passing `env` or `secrets` into a scheduled Run would persist raw values, which ADR-0003 forbids. Sessions avoid this because their scheduled functions (`pollSessionCommand`, teardown, cost re-settle) receive only identifiers: the poller recovers secret values from the guest at tick time. Until Convex offers a non-persisting scheduling path, one-shot Runs stay out of scope.

## Validation guardrails

The SDK, Convex HTTP, MCP and CLI share identical validation: names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`, reserved shell and loader names (`LD_PRELOAD`, `BASH_ENV`, `ENV`, `IFS`, `DYLD_*`, `KUBIK_*` and others) are rejected, values must be NUL-free strings, `env` and `secrets` keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Rejections are `400 bad_request` and name only the offending variable, never a value. The CLI reads secret values from the process environment via `--secret-env KEY`, never from argv or shell history.

## Consequences

- Session commands can reference injected variables naturally (`$MY_TOKEN`), and reconnecting clients keep redacting streams because values are recoverable from the guest.
- `envNames` and `secretNames` appear in public Session and Session Command views; `envHash` never does, and it exists only for idempotency replay comparison.
- Guest files are ephemeral with the sandbox: Session close or kill destroys them, so secrets never outlive their Session.
- Guests can read their own `/tmp/.kubik` files; this is accepted because the values are already inside that guest's environment by design.
- A Provider outage between sandbox creation and the env write costs one boot attempt before failover, which matches the existing boot failure budget.
