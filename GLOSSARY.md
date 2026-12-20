# Kubik

Real-time sandbox routing, side-by-side provider racing, and live execution Mission Control for coding agents and developers.

## Language

**Provider**:
A cloud sandbox backend capable of creating an isolated execution environment, running commands, streaming output, and tearing the environment down (`daytona`, `blaxel`, `instabox`, `boxd`, or `luxor`), with optional per-workspace `$0` pre-call fault injection (`providerFaults`) for failover testing.
_Avoid_: Backend, vendor, runner, lane (except when referring to a Race's visual column)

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
The tracked lifecycle record of a concrete remote sandbox instance created for an Attempt or a Session, recording its provider-issued reference, expiry deadline, and cleanup state (`active`, `released`, `reaped`, `killed`) to guarantee zero leaked sandboxes.
_Avoid_: Container, instance, ledger row, orphan

**Session**:
A long-lived stateful sandbox workspace backed by a single Sandbox Lease across multiple commands and file transfers until explicitly closed, killed, or reaped on TTL expiry.
_Avoid_: Persistent run, workspace VM, long-lived container

**Session Command**:
A foreground or detached command executed inside an active Session, tracking its stream output, incremental cursor, exit code, and cancellation state without provisioning a new sandbox.
_Avoid_: Job, task, background run, attempt

**Run Explanation**:
A saved, model-written account of why a finished Run took its route and, if it failed, why it failed, written once per Run and shown to everyone who can see that Run.
_Avoid_: AI summary, insight, diagnosis, analysis
