# Local Docker Provider and host isolation

Developers can run trusted commands and long-lived Sessions on their own Docker Engine without a cloud account. The same Routing Policy can also select a cloud Provider. We need an explicit way to choose where code and Session secrets may run, especially on deployments that accept HTTP requests.

## Decision

The catalog defines `ProviderKind = "real" | "local"`. Cloud Providers keep `kind: "real"` and positive hourly prices. The Local Docker Provider uses `id: "docker"`, `kind: "local"` and the existing `SandboxProviderAdapter` interface. The SDK calls the Engine API directly over Node HTTP or HTTPS, with no additional Provider package.

Only the operator or the Standalone process can enable Docker. Set `KUBIK_DOCKER_ENABLED=1` (or `true`, case-insensitive), or pass `createKubikClient({ docker: true })` or a `DockerProviderOptions` object as `docker` in Standalone mode. Self-hosted Convex operators must give the Node actions access to the daemon and run `providers:seedProviders` after changing configuration. Convex omits unconfigured local Providers from `providers:listProviders`, so the hosted fleet on kubik.my.id remains cloud-only.

- `DOCKER_HOST` overrides the endpoint only. The defaults are `/var/run/docker.sock` on POSIX and `\\.\pipe\docker_engine` on Windows. The adapter accepts `unix://`, `npipe://`, `https://`, `http://` and `tcp://`. The last two use plaintext HTTP.
- `KUBIK_DOCKER_IMAGE` overrides the runtime defaults of `debian:bookworm-slim` for Bash and Sessions, `python:3.12-slim` for Python and `node:22-slim` for Node. A Standalone `docker.defaultImage` takes precedence over the environment. An explicit Session Custom Image takes precedence over both.
- Neither environment override enables Docker. HTTP callers may select a configured Provider by ID. Never take the daemon address from request data, including an HTTP-supplied `DOCKER_HOST` or any `X-Kubik-Docker-*` header. A caller-controlled address would let a client direct server-side requests to internal services (SSRF). Docker has no BYOK header, drawer entry or BYOK-only fallback.

## Host isolation and teardown

Each Docker sandbox is a container that shares the Engine host's kernel. It lacks a separate VM boundary. Enable it only for trusted callers, commands and images. The daemon and its administrators are inside the trust boundary, including access to guest files holding [Session secrets](0012-session-env-and-secrets-zero-persistence.md). Keep the daemon private. The default configuration does not block outbound network access.

The adapter sends `CapDrop: ["ALL"]`, `SecurityOpt: ["no-new-privileges:true"]`, `PidsLimit: 256` and `Binds: []` in `HostConfig`. No host directory or Docker socket is mounted. The default matches `small` (1 vCPU and 2 GB). All four Sandbox Sizes set `NanoCpus`, `Memory` and an equal `MemorySwap` limit. The operator supplies the host capacity.

Normal teardown force-deletes the container by ID with volume removal and accepts a missing container as success. Each create carries a unique `kubik.create-nonce` label alongside `kubik.managed` and the Run or Session ID. On a failed, aborted or timed-out create, recovery retries deletion by ID or, if the ID is unknown, looks up and verifies the exact nonce before deleting matches. This bounded cleanup is best effort when the daemon is unreachable.

## Routing and cost

Docker uses allocated billing with `hourlyUsd`, `vcpuHourUsd` and `gbHourUsd` all zero. Kubik records exact `$0` usage at every size. The operator pays for the host. Convex excludes local usage from cloud Run and Session budgets and allows local `xlarge` without BYOK. Rate limits, Sandbox Leases and shared Session slots still apply. A local Race lane never exempts a cloud lane from its own limits.

Docker comes last in the default failover chain. When eligible, it ranks first on price under `cheapest` and competes on latency under `fastest`. A daemon outage during boot can send an unpinned request to an eligible, billable cloud Provider. Pin `provider: "docker"` to keep execution local. A rejected image is a setup failure. Kubik does not replay a command on another Provider after execution starts.

## Consequences and deferred work

Docker supports detached Session Commands (`background`) and Custom Images (`imageKind: "oci"`). Version 1 omits `ports` and publishes no host ports. Requiring `ports` excludes Docker and preserves the [HTTPS Preview URL contract](0010-session-preview-urls.md). Localhost Preview URLs remain deferred.

Part 2, One-Command Self-Hosting, will address Compose and an unlimited cloud budget mode via `DAILY_BUDGET_CAP_USD=0`. Local pricing works independently of that future setting.
