# Kubik

Real-time sandbox routing, side-by-side provider racing, and live execution Mission Control for coding agents and developers.

## Language

**Provider**:
A service that creates a sandbox, runs commands, streams output and tears the sandbox down. Kubik supports cloud Providers (`daytona`, `blaxel`, `instabox`, `boxd`, `luxor`, `modal`, `vercel`, `sprites`, `archil`, `boat`, `smolmachines`) and the opt-in Local Docker Provider (`docker`). Per-workspace `$0` pre-call fault injection (`providerFaults`) supports failover testing.
_Avoid_: Backend, vendor, runner, lane (except when referring to a Race's visual column)

**ProviderKind**:
The catalog classification `"real" | "local"`. Cloud Providers use `real` and have positive hourly prices. A `local` Provider uses operator-managed infrastructure and can have a zero hourly price.

**Local Docker Provider**:
The opt-in `docker` Provider runs containers on an operator's Docker Engine. Containers share the host kernel and lack VM isolation. Kubik records `$0` usage outside cloud budgets. Docker supports OCI Custom Images and detached Session Commands, with no Preview URLs or BYOK header.

**Run**:
A single logical command execution request submitted from Mission Control or the SDK, tracking its overall lifecycle (`queued`, `booting`, `running`, `succeeded`, `failed`, `killed`, `timed_out`), aggregated cost, output, and optional parent Race.
_Avoid_: Job, task, execution, invocation

**Attempt**:
One concrete execution try of a Run on a single Provider, owning at most one Sandbox Lease, its boot and execution durations, estimated cost, exit code, failure class (`command`, `setup`, or `infra`), and output log stream.
_Avoid_: Retry, step, sub-run

**Race**:
A parallel comparison group of two to four Runs executing the same command simultaneously across distinct Providers to compare boot latency, execution time, cost, and output, and optionally promote a winning Routing Policy.
_Avoid_: Benchmark, comparison, arena, shootout

**Routing Policy**:
The workspace-scoped (`ownerId`) selection rule (`fastest`, `cheapest`, or `failover_chain`, including fallback thresholds) that determines which Provider or ordered Provider sequence handles unpinned Runs and Sessions from both Mission Control and the SDK.
_Avoid_: Strategy, rule, profile, preset

**Route Preview**:
A live, read-only forecast showing which Provider the active Routing Policy would select right now along with estimated cost and expected boot latency, updating immediately as health or policies change.
_Avoid_: Quote, dry-run, simulation

**Cooldown**:
A temporary quarantine window applied to a Provider after consecutive infrastructure failures, excluding it from automatic routing until the window expires or an operator clears it.
_Avoid_: Ban, backoff, pause, mute

**Sandbox Lease**:
The tracked lifecycle record of a concrete sandbox created for an Attempt or a Session, recording its provider-issued reference, expiry deadline, and cleanup state (`active`, `released`, `reaped`, `killed`) to guarantee zero leaked sandboxes.
_Avoid_: Container, instance, ledger row, orphan

**Session**:
A long-lived stateful sandbox workspace backed by a single Sandbox Lease across multiple commands and file transfers until explicitly closed, killed, or reaped on TTL expiry.
_Avoid_: Persistent run, workspace VM, long-lived container

**Preview URL**:
An ephemeral HTTPS link to a listening port on a ready Session. A signed link carries an access token and a public link needs no token. The Provider supplies the expiry when available. Otherwise the link lasts for the Session lifetime.

**Sandbox Size**:
A named minimum of vCPU and memory (`small` 1 vCPU / 2 GB, `medium` 2 / 4, `large` 4 / 8, `xlarge` 8 / 16) that a Run, Race or Session asks for. Only Providers that can meet it are routed to. The Provider may give more than the minimum, and Kubik records what it actually gave. Without one, each Provider uses its own default size.
_Avoid_: Preset, tier, instance type, shape, plan

**Custom Image**:
A public container image, pinned to a tag or digest, that a Session boots from instead of the Provider's default image. Only Providers that accept public image references are routed to.
_Avoid_: Template, snapshot, base image, runtime

**Plan**:
A read-only answer to whether a Run, Race or Session can be placed, built from the same inputs a create takes (`size`, `require`, `image`, TTL). It reports `ok`, a typed `reason`, the placement, fallbacks, estimated cost, and a per-Provider `walk` of why each Provider was eligible or skipped, and never creates anything. Route Preview stays the live forecast of the active Routing Policy.
_Avoid_: Quote, simulation, estimate

**Session Command**:
A foreground or detached command executed inside an active Session, tracking its stream output, incremental cursor, exit code, and cancellation state without provisioning a new sandbox.
_Avoid_: Job, task, background run, attempt

**Run Explanation**:
A saved, model-written account of why a finished Run took its route and, if it failed, why it failed, written once per Run and shown to everyone who can see that Run.
_Avoid_: AI summary, insight, diagnosis, analysis
