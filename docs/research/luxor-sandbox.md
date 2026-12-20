# Luxor Agent Cloud Sandbox Research (5th Provider)

- **Scope:** Verify the assumptions in the local, uncommitted plan `.scratch/luxor-provider/plan.md` before adding Luxor (`@luxorai/sandbox`, formerly Tenki) as Kubik's 5th Provider: detached jobs, Convex bundling, file paths, exec timeouts, create errors, lifetime, cost, client lifecycle and limits.
- **Sources:** `@luxorai/sandbox@1.12.3` package (`npm pack`, cited as `sdk:dist/esm/<file>:<line>`; source repo [LuxorLabs/tenki-sdk-es](https://github.com/LuxorLabs/tenki-sdk-es)), Luxor docs ([SDK](https://luxor.ai/docs/sandbox/sdk.md), [Sessions](https://luxor.ai/docs/sandbox/sessions.md), [Troubleshooting](https://luxor.ai/docs/sandbox/troubleshooting.md), [Pricing](https://luxor.ai/docs/pricing.md), [Changelog](https://luxor.ai/docs/changelog.md)), `convex@1.51.2` docs in `node_modules/convex/docs/`, and one live probe.
- **Live probe:** one session (`01a28ee6-f7cd-75d2-a519-7c7333084f98`), 1 vCPU / 1024 MB, `maxDurationMs: 300000`, `allowInbound: false`, tag `kubik-research`, closed in `finally`, run from `%TEMP%\luxor-probe` with Node 26. Key loaded from `.env.convex` inside the process and never printed. Billed 37 s, `$0.000685`.
- **Date inspected:** 2026-12-19

---

## Summary

| #   | Question                               | Answer                                                                                                                                                                                                  | Confidence                                            |
| --- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 1   | Background job survives its start exec | Yes, with stdout/stderr redirected. Plain `nohup … &`, `setsid nohup … &` and Kubik's Boxd start script all survived and were read by later execs from a fresh client. Killed by a guest-agent restart. | Confirmed live + by docs                              |
| 2   | Convex Node runtime can bundle the SDK | Yes. No native addons; only `ws` is CJS, same pattern Kubik's existing Providers already ship. ~745 KB bundled. No `externalPackages` needed.                                                           | Confirmed by local bundle; runtime `require` inferred |
| 3   | File ops under `/tmp`                  | `{ user: "tenki" }` write/read round trip works; without `user` it throws `PermissionDeniedError`. Needs SDK ≥ 1.12.0. Default user `tenki`.                                                            | Confirmed live + by source                            |
| 4   | Exec timeout shape                     | Resolves `status: "TIMED_OUT"`, `exitCode: -1`, `reason: "timeout"`. Does not throw. Wall time can exceed the budget.                                                                                   | Confirmed live                                        |
| 5   | Create failures                        | `WaitReadyFailedError` / `TemplateRuntimeFailedError` carry `.session`; `name` equals the class name.                                                                                                   | Confirmed by source                                   |
| 6   | Lifetime and cost                      | Default 30 min, ≤24 h per create/extend; at timeout a used session is **paused**, not terminated. Cost stays `ACCRUING` with `totalUsd: "0"` for ≥15 s after close; `FINAL` within ~1 min.              | Confirmed live + docs                                 |
| 7   | Client lifecycle                       | Explicit `authToken` + `baseUrl` beat env. `client.close()` only drops the HTTP/2 connection; it does not terminate sessions. `client.get(id)` from a fresh client works.                               | Confirmed by source + live                            |
| 8   | Limits                                 | Starter: 250 concurrent vCPU / 500 GiB, max machine 16 cores / 64 GiB. 1 vCPU / 1024 MB is valid. No documented create rate limit.                                                                      | Confirmed by docs + live `getUsage()`                 |

---

## Q1. Do background processes survive the exec that started them?

**Answer: yes, as long as the child's stdout and stderr are redirected.** They live until they exit, the session pauses and resumes (same PID), or the guest-agent restarts. `nohup` and `setsid` do not change survival or cgroup. **Confidence: confirmed live, and by docs.**

- **Docs:** `exec` streams stdout/stderr until they close, so a bare `&` child that keeps them open hangs `exec`. With output redirected and stdin detached, `exec` returns and the child "keeps running" ([troubleshooting, exec hangs when starting a background server](https://luxor.ai/docs/sandbox/troubleshooting.md#exec-hangs-when-starting-a-background-server)). Such a process "is not durable": it runs in the guest-agent's cgroup, a guest-agent restart kills it, and `nohup` does not help because SIGHUP is not the signal involved (same section; also [sessions, Pausing and resuming](https://luxor.ai/docs/sandbox/sessions.md#pausing-and-resuming)).
- **Changelog 2026-11-13:** the sandbox agent now has a 512 MiB memory limit and restarts itself; "Processes it started will stop when it restarts". An unresponsive agent now triggers a VM reboot ([changelog](https://luxor.ai/docs/changelog.md)).
- **Live, all three started with one exec each, then polled with separate execs through a second `LuxorSandbox` + `client.get(id)`:**

  | Variant                                                                                                  | Start exec wall     | Poll at ~5 s                              | Poll at ~26 s                                             |
  | -------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------- | --------------------------------------------------------- |
  | `nohup sh -c '(sleep 20; echo done); echo $? > /tmp/kp-a.exit' > /tmp/kp-a.log 2>&1 & echo $!`           | 236 ms, `SUCCEEDED` | running, pgid/sid 1756 (not its own)      | log `done`, exit `0`                                      |
  | `setsid nohup sh -c '…' > /tmp/kp-b.log 2>&1 & echo $!`                                                  | 234 ms, `SUCCEEDED` | running, pgid = sid = pid 2060            | log `done`, exit `0`                                      |
  | `buildBoxdDetachedStartScript("/tmp/.kubik-jobs/<token>", "sleep 20; echo done; echo oops >&2; exit 3")` | 348 ms, `SUCCEEDED` | `parseBoxdDetachedPollOutput` → `running` | `exited`, `exitCode: 3`, stdout `done\n`, stderr `oops\n` |

- **Guest facts from the probe:** Ubuntu 24.04.5, `systemd` is PID 1, exec'd processes are in cgroup `0::/system.slice/guest-agent.service/workload`, and `setsid`, `nohup`, GNU `dd` 9.4 (`iflag=skip_bytes`), `base64` and `stat` are present. Kubik's Boxd start and poll scripts work unchanged.
- **Process groups:** only the `setsid` variants get `pgid == pid`. Kubik's kill (`kill -TERM -- -<pid>`, `packages/sdk/src/providers/boxd.ts:681`) relies on that, and the Boxd start script already uses `setsid -f … < /dev/null` (`boxd.ts:366`).
- **cgroup memory limits (live, 2026-12-20, sessions `01a28f42-ef97-7d1a-9865-ccd16a97b408` and `01a28f43-39ec-7298-8335-a0829796207c`, 1 vCPU / 1024 MB):** `cat /sys/fs/cgroup/system.slice/guest-agent.service/memory.max` → `max`, and `cat /sys/fs/cgroup/system.slice/guest-agent.service/workload/memory.max` → `max` (`workload/memory.high` also `max`). The 512 MiB limit sits on a sibling cgroup: `/sys/fs/cgroup/system.slice/guest-agent.service/agent/memory.max` → `536870912`. The agent process (`MainPID` 1756, RSS ~19 MB) runs in `…/guest-agent.service/agent`; exec'd commands run in `…/workload`. `systemctl show guest-agent.service` reports `MemoryMax=infinity`, `MemoryHigh=infinity`, `Restart=always`, and the unit sets `MemoryAccounting=yes`, `MemoryLow=64M`. `/proc/meminfo` `MemTotal` was 980 900 kB.
- **What that means:** user commands do **not** share the agent's 512 MiB limit. They are bounded only by the VM's RAM (~958 MiB on a 1024 MB sandbox), so the kernel OOM killer, not a cgroup limit, handles a command that uses too much memory. The unit file's comments say an agent restart also stops the workload processes (`KillMode=control-group`), so a restart still kills detached jobs (they then poll as `lost`), but a big user command does not count toward the agent's limit. **Confidence: confirmed live.**

## Q2. Can Convex's Node runtime bundle and run `@luxorai/sandbox`?

**Answer: yes, bundled normally; Kubik does not need `node.externalPackages`.** **Confidence: confirmed by a local Convex-equivalent esbuild bundle; that the runtime provides `require` is inferred from Kubik's existing Providers.**

- **Package shape:** dual ESM/CJS `exports`, `engines.node >= 22`, deps `@bufbuild/protobuf`, `@connectrpc/connect`, `@connectrpc/connect-node`, `ws` (`sdk:package.json`). No `.node` binaries or `binding.gyp` anywhere in the install tree. The only dynamic requires are `ws`'s optional `bufferutil` / `utf-8-validate`, inside try/catch.
- **Convex limits:** 230 MB total code size (`node_modules/convex/docs/functions/bundling.mdx:53`, `production/state/limits.mdx:88`). External packages are for packages that cannot be bundled, and they are installed in full without tree-shaking (`bundling.mdx:121-196`). Node actions run on Node 24 by default (`functions/runtimes.mdx:268`), which meets `>= 22`. Node action RAM is 512 MiB by default (`limits.mdx:87`).
- **Local bundle test:** `esbuild` run with the options from `node_modules/convex/dist/cjs/bundler/debugBundle.js:72-103` (`platform: node`, `format: esm`, `splitting`, `conditions: ["convex","module"]`, `minifyIdentifiers`, `keepNames`). The entry used the planned wrapper's `await import("@luxorai/sandbox")`. Result: 0 warnings, 0 errors, **745 KB** output (inputs: SDK 782 KB, protobuf 375 KB, connect 272 KB, ws 135 KB, connect-node 69 KB).
- **Running it:** as pure ESM it fails with `Dynamic require of "events" is not supported`, because esbuild's `__require` shim is used for `ws` (the only CJS input). With a global `require`, it loads, constructs `LuxorSandbox`, and error classes keep their names under minification. Kubik's current wrappers bundled the same way (`convex/providers/{daytona,blaxel,boxd,instabox}.ts`) already contain the same shims (`events` ×14, `http2` ×6, `bufferutil`, `utf-8-validate`, …), and those run in production. So Convex's Node runtime supplies `require`, and Luxor needs nothing extra.
- **Plan's fallback:** Task 4 step 4 (`externalPackages: ["@luxorai/sandbox"]` if the push fails) is a reasonable fallback but should not be needed. If it is ever used, `ws` and `@connectrpc/*` must also resolve at runtime, and `bundle-analyzer` is the first thing to check (`bundling.mdx:73-104`).

## Q3. File ops outside `/home/tenki`

**Answer:** `session.writeFile("/tmp/kubik-probe.txt", bytes, { user: "tenki" })` followed by `readFile(…, { user: "tenki" })` round-tripped 37 bytes unchanged. The file is `-rw-r--r-- tenki tenki`. Without `user`, the write threw `PermissionDeniedError: write file failed: path outside workdir: /tmp/kubik-probe-nouser.txt (workdir: /home/tenki)`. **Confidence: confirmed live.**

- File calls are rooted at the default user's home and reject absolute paths outside it, including `/tmp`, unless you act as a user or write as root ([sessions, File operations](https://luxor.ai/docs/sandbox/sessions.md#file-operations)). `user` on file calls needs **SDK 1.12.0+** ([Act as another user](https://luxor.ai/docs/sandbox/sessions.md#act-as-another-user)). The SDK refuses a named user up front when the host does not support it (`CapabilityUnavailableError`, `sdk:dist/esm/session.js:476`, `:678`, `:712`).
- **Default user:** `uid=1000(tenki)`, `HOME=/home/tenki`, and exec's default `cwd` is `/home/tenki` (live). This holds unless a template sets a different default user.
- **Single-call limit:** 32 MiB for a non-streaming read or write; larger files throw `FileTooLargeError` (`sessions.md#file-operations`, `sdk:dist/esm/session.js:81`). With `user` set, writes above 32 MiB go through the single-stream path, not parallel parts (`session.js:686-694`).
- `/tmp` survives a pause but is cleared when you create a snapshot ([sessions](https://luxor.ai/docs/sandbox/sessions.md#pausing-and-resuming)). Kubik takes no snapshots, so this does not affect it.

## Q4. Exec timeout shape

**Answer:** `exec(cmd, { timeoutMs })` resolves; it does not throw. Live run of `sleep 5; echo late` with `timeoutMs: 1000` returned `status: "TIMED_OUT"`, `exitCode: -1`, `reason: "timeout"`, empty stdout, **after 5255 ms**. **Confidence: confirmed live, and by source.**

- The guest-agent enforces the budget and resolves a spent one with `TIMED_OUT` (`sdk:dist/esm/options.d.ts:151`). `timedOut` takes precedence over the exit code (`session.js:1615`). `0` or no value means unbounded (`process.js:95`). The wire field is `uint32` ms (`process.js:108`), and the guest also applies its own maximum, which is not published. **Max: unknown.**
- **`CommandTimeoutError`** comes only from a gRPC `DeadlineExceeded` status (`errors.js:372`). The sandbox client sets no per-RPC deadline: `ClientOptions.timeoutMs` is only used by the workspace client (`workspace.js:25`). So a normal exec timeout never produces it, even though the docs' catch example implies it does ([sdk.md, Errors](https://luxor.ai/docs/sandbox/sdk.md#errors)). Keep the plan's mapping anyway.
- **Wall time can exceed `timeoutMs`:** the shell was killed at about 1 s, but the stream stayed open until the orphaned `sleep 5` released the inherited stdout pipe. **Inferred from one sample.** A hung grandchild could keep a Convex action waiting past its 10-minute limit. Passing `signal: AbortSignal.timeout(timeoutMs + grace)` makes the SDK send TERM and reject at once (`process.js:350-363`).

## Q5. Create failures and leaks

**Confidence: confirmed by source; error names also checked in the bundled build.**

- **Thrown before any RPC:** `MissingAuthTokenError` / `InvalidAuthTokenError` come from the **constructor**, for an empty key or one without the `lx_`/`tk_` prefix (`auth.js:5-18`, `client.js:53`). `InvalidResourceConfigError` comes from `create()` (`resources.js`, `client.js:182`).
- **From the create RPC (`mapError`, `errors.js:334-430`):** `InvalidArgumentError` (for example a bad tag), `UnauthorizedError`, `PermissionDeniedError`, `QuotaExceededError` / `CapacityUnavailableError` / `RateLimitedError` (all `ResourceExhausted`, split by message text, `errors.js:374-387`), `UnavailableError`, `InvalidStateError`, `SessionNotFoundError`, or a generic `SandboxError`.
- **After the session is admitted:**
  - `SessionTerminatedError` if the session is already terminal (`client.js:321`).
  - `WaitReadyFailedError` with `.session` if the wait budget runs out and the session is not terminal (`client.js:330`, class at `errors.js:205`).
  - `TemplateRuntimeFailedError` with `.session` for template runtime failures (`client.js:294`, `errors.js:196`).
  - Docs: the sandbox "exists and bills until you close it"; a session stuck in `CREATING` is reaped automatically ([sessions, Create and wait](https://luxor.ai/docs/sandbox/sessions.md#create-and-wait), [sdk.md, Errors](https://luxor.ai/docs/sandbox/sdk.md#errors)).
- **`name`:** every class sets `name` to its own class name, either as a class field (`name = "WaitReadyFailedError"`) or in the constructor (`errors.js:2-246`). After Convex-style minification, `new C().name` still matched for `WaitReadyFailedError`, `TemplateRuntimeFailedError`, `CommandTimeoutError`, `RateLimitedError` and `InvalidAuthTokenError`, and a bad key in the constructor surfaced as `InvalidAuthTokenError`.
- **Default wait:** 180 s (`constants.js:28`), or 2 h for `fromTemplateSpec` creates. Live create took **3.4 s**.

## Q6. Lifetime and cost

**Confidence: confirmed by docs and live.**

- **Limits ([sessions, Session lifetime](https://luxor.ai/docs/sandbox/sessions.md#session-lifetime)):**
  - Default lifetime is 30 min, fixed from creation; activity does not extend it.
  - `maxDurationMs` is at most 24 h at create. A larger value is capped with a `MAX_DURATION_CAPPED` warning.
  - One `extend` adds up to 24 h (more is silently capped to 24 h), and repeated extends have no total cap.
  - `sticky: true` means the session never times out.
- **At timeout:** a session you used (exec, SSH or exposed port) is **paused**, keeping memory and disk until its pause retention expires. An unused session is terminated (same section). Paused sessions bill paused storage (`billedPausedSeconds`, `PAUSED_STORAGE` line; `sdk:dist/esm/cost.d.ts`). `pauseRetentionMs` defaults to the workspace maximum (`options.d.ts:77-81`).
- **`timeoutAt` / `extend` (live):** `timeoutAt` is a `Date` and equalled create time + 300 s. After `extend(60_000)` the handle's `timeoutAt` moved +60 000 ms at once, because `extend` applies the returned session (`session.js:981`). `refresh()` showed the same value.
- **Cost API:** `getSessionCost(id)` / `session.cost()` return `{ status: "UNSPECIFIED"|"ACCRUING"|"FINAL"|"UNAVAILABLE", totalUsd?: decimal string, lines[], asOf?, billedRunningSeconds, billedPausedSeconds }`. `FINAL` means the amounts will not change; `UNAVAILABLE` marks pre-tracking sessions (`cost.d.ts`).
- **Cost timeline (live):**

  | When                             | `status`   | `totalUsd`   | `billedRunningSeconds` |
  | -------------------------------- | ---------- | ------------ | ---------------------- |
  | Before close (~38 s old)         | `ACCRUING` | `"0"`        | 0                      |
  | 0 s, 5 s and 15 s after close    | `ACCRUING` | `"0"`        | 0                      |
  | ~54 s after close (`asOf` +23 s) | `FINAL`    | `"0.000685"` | 37                     |

  The `FINAL` amounts are CPU 37 vCPU-s = `$0.000518` and memory 37 GiB-s = `$0.000167`. Both match the list prices (`$0.000014/vCPU-s`, `$0.0000045/GiB-s`, [pricing](https://luxor.ai/docs/pricing.md)) with per-second billing. After close, `client.get(id).state` was `TERMINATED`.

## Q7. Client lifecycle

**Confidence: confirmed by source; reconnect confirmed live.**

- **Env precedence:** `authToken` (or its alias `apiKey`) beats `LUXOR_AUTH_TOKEN` → `LUXOR_API_KEY` (prefix-checked) → `TENKI_*` (`auth.js:14-18`, `constants.js:18`, `env.js:3-15`). A non-empty `baseUrl` beats `LUXOR_API_ENDPOINT` / `LUXOR_API_URL` / `TENKI_*` (`client.js:54`). Two env vars are still read even when both options are passed:
  - `LUXOR_SANDBOX_GATEWAY_URL` / `TENKI_SANDBOX_GATEWAY_URL`, SSH only (`client.js:57`).
  - `LUXOR_SDK_RUN_TRACE_TIMING=1`, which prints timing to stderr (`process.js:22-23`).

  Neither affects the API endpoint or the key.

- **`client.close()`** is synchronous and only aborts the HTTP/2 session manager (`client.js:1416-1418`). It never terminates sessions. `session.close()` terminates the session; it is idempotent and safe to retry (`session.js:941`). `session.release()` drops a handle's data-plane connections without terminating the session (`session.js:930`). The probe exited cleanly after `client.close()`, without releasing the extra handles.
- **`client.get(id)`** is one `GetSession` RPC (`client.js:360`). It worked from a brand-new client in the same process: **4.0 s** on the first call (new HTTP/2/TLS connection) and **0.9 s** on the second. The first exec on a fetched handle also mints a data-plane credential (`session.js:302-320`). Nothing in it ties a handle to its process, so the same holds for a fresh Convex action. **Inferred.**
- **Warnings:** by default `create()` warnings go to `console.warn` (`warning.js:6`, `client.js:52`). Live, every create in this workspace logged `RESTRICTED_NETWORK` (see Q8). Pass `warningHandler` to route them, or `null` to drop them.

## Q8. Limits

**Confidence: confirmed by docs and live `getUsage()`, except rate limits (unknown).**

- **Starter plan ([pricing](https://luxor.ai/docs/pricing.md)):** 250 concurrent vCPUs, 500 GiB concurrent memory, machine size up to 16 cores / 64 GiB, 1,000 GiB storage. The limits count runners and sandboxes together. Live `getUsage()` returned `max_concurrent_vcpus` max 250, `max_concurrent_memory` max 536 870 912 000 bytes (500 GiB), and `preview_urls_per_workspace` max 100. `getUsage()` is the documented pre-create quota check (`client.d.ts:61-68`).
- **Rate limits:** no published create rate limit. `RateLimitedError` is chosen when a `ResourceExhausted` message contains "rate limit" (`errors.js:382`); other `ResourceExhausted` errors become `QuotaExceededError` or `CapacityUnavailableError`. Python marks `RateLimitedError` `retryable = True` ([sdk.md](https://luxor.ai/docs/sandbox/sdk.md#errors)). The TS error carries no retry-after field, so use your own backoff. **Unknown beyond that.**
- **Size:** the docs say `cpu_cores 1..16`, `memory_mb 512..65536` ([sdk.md](https://luxor.ai/docs/sandbox/sdk.md)). The SDK itself accepts `cpuCores 1..128`, `memoryMb 256..524288` (even) (`resources.js:1-45`, `client.d.ts:41`); the workspace limit applies server-side. Service defaults if unset are 2 vCPU / 4096 MB / 5 GiB disk. **1 vCPU / 1024 MB is valid (live).**
- **Tags and metadata:**
  - **Tags:** ≤ 20; each is trimmed and lowercased, then must be ≤ 32 chars of `a-z0-9_:.-`, starting with a letter or digit. One bad tag fails the whole create with `InvalidArgumentError` ([sessions](https://luxor.ai/docs/sandbox/sessions.md), `options.d.ts:91`; the SDK lowercases at `client.js:155`).
  - **Metadata:** `Record<string, string>` with no documented limits.
- **Restricted network:** live create warned `RESTRICTED_NETWORK`. Until a workspace has _purchased_ credits (top-up, auto-reload or paid plan; free credits do not count), new sandboxes reach only a list of common developer services on TCP 80/443/22. Other hosts fail to resolve or time out, and sandboxes created before the purchase stay restricted ([sessions, Restricted network](https://luxor.ai/docs/sandbox/sessions.md#restricted-network)).
- **Workspace state:** live `getUsage()` showed 3.6 GB of storage already used in this key's workspace. It may not be a brand-new workspace.

---

## Implications for the Kubik plan

1. **Review Focus 1 / Task 6 step 3 ("fallback: wrap in `setsid`")** is not needed. `buildBoxdDetachedStartScript` already uses `setsid -f … < /dev/null` and passed live. The real durability risks are a guest-agent restart (`lost`) or a reboot (caught by the `boot_id` check). Keep the Task 6 live check, but also read the cgroup `memory.max` values from Q1. If the 512 MiB agent limit covers `workload`, 1 GB sandboxes cannot run memory-heavy commands safely.
2. **The architecture line "Detached commands reuse the Boxd nohup scripts"** is slightly off. They are `setsid -f` scripts and need no change.
3. **Global Constraints, Luxor limits "`cpuCores` 1..16, `memoryMb` 512..65536":** these match the docs and Starter max size, so they are fine as Kubik's own clamp. The SDK itself allows more (1..128, 256..524288).
4. **Task 2/3, `maxDurationMs: (timeout + 60/120) * 1000` as the leak safety net:** wrong assumption. A session that has run any exec is **paused** at its deadline, not terminated, and keeps billing paused storage until pause retention ends. Every path must call `session.close()`. Also consider a small `pauseRetentionMs` on runs; its minimum is not documented.
5. **Review Focus 3 / Task 2 exec timeout:** the `TIMED_OUT` → 408 mapping is right, and `exitCode` is `-1` then. But exec can return long after `timeoutMs` when a grandchild holds the pipe (5.3 s for a 1 s budget). Add `signal: AbortSignal.timeout(timeoutMs + grace)` and map the abort to 408 too.
6. **Task 3 `getUsageByRef`:** right after close the API returns `ACCRUING` with `totalUsd: "0"`; it became `FINAL` within about 1 minute. Treat `ACCRUING` with `billedRunningSeconds === 0` as `null` (not yet metered), not as `costUsd: 0, exact: false`. Alternatively, re-read the cost later.
7. **Catalog `baselineBootMs: 1500`** is too low. Measured: create 3.4 s and create-to-first-exec 3.7 s. Trivial exec measured ~230 ms wall (~10 ms in the guest), close to the plan's 250 ms. Reconnecting via `client.get` from a fresh client added 0.9 to 4.0 s.
8. **Task 2 default factory:** `new LuxorSandbox(...)` throws `InvalidAuthTokenError` synchronously for a non-`lx_`/`tk_` BYOK key. Call it inside the adapter's try so it classifies as `setup`. Also pass `warningHandler` so `RESTRICTED_NETWORK` / `MAX_DURATION_CAPPED` do not go to `console.warn`.
9. **Task 3 `dispose()`:** "`client.close()` only" is correct in that it does not terminate the session. Also call `session.release()` to drop that handle's data-plane connections.
10. **Task 3 `renewTtl`:** `extend` updates `timeoutAt` on the handle, so the pre-`refresh()` is only needed to read the current deadline. A single `extend` adds at most 24 h, silently capped.
11. **Task 2 classify list:** add `FileTooLargeError` (32 MiB single-call file limit) and `CapabilityUnavailableError` (host lacks `user` support) → `infra`. Name matching on `err.name` is safe.
12. **Task 4 `externalPackages` fallback:** should not be needed (745 KB bundle, same CJS `ws` pattern as the existing Providers).
13. **Task 7 live demo / Human step 1:** a workspace that has never _purchased_ credits gets restricted-network sandboxes, and the hackathon credit probably does not count. Race commands that fetch from arbitrary hosts will fail there. Confirm the key comes from the new hackathon workspace; this one already holds 3.6 GB of storage.
