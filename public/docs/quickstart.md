# Quickstart

Route Runs and Sessions on hosted Kubik or try Docker in Standalone mode.

Guide 01 (Getting started). Canonical page: https://kubik.my.id/docs/quickstart

## What Kubik routes

Runs get a fresh sandbox per Attempt and tear it down afterwards. Sessions keep one sandbox across commands and file transfers until closed or the TTL ends.

- **Runs & Races:** Use ephemeral Runs for stateless commands and compare latency and cost in Races across 2 to 4 Providers.
- **Stateful Sessions:** Use kubik.sessions when multiple commands, builds, dev servers, or browser test suites share a filesystem across minutes or hours.
- **Sandbox Sizes:** Runs, Races and Sessions take an optional Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum; Kubik routes only to Providers that meet it and returns the size and resources actually given. On kubik.my.id, shared keys can use up to large; xlarge needs BYOK keys.
- **Tracked Sandbox Leases:** Every Attempt and Session owns a Sandbox Lease. Kubik reaps the sandbox when its TTL ends and retries failed cleanup.

## Try the live workspace without signup

Kubik requires no account or login: each browser stores a local workspace token (kubik_owner_secret) hashed via SHA-256 on Convex so your private BYOK runs, routing policies, fault toggles, and API keys stay isolated while public UI demos remain inspectable read-only.

## Generate an API key

Create a hashed kbk_ Bearer token from Routing & SDK (self-serve workspace keys carry ["runs", "sessions:demo"] scopes and require stateless X-Kubik-* BYOK headers to launch real Sessions) or mint an operator key with full deployment-credential session access via Convex CLI.

**Mint an operator key (Convex CLI)**

```
npx convex run apiKeys:internalCreateApiKey '{"name":"prod-agent","scopes":["runs","sessions"]}'
```

## First ephemeral run

Execute a single command through the active workspace Routing Policy using the zero-dependency @kubik-dev/sdk package, the machine-first kubik CLI, or plain curl.

**Run an ephemeral command**

*TypeScript SDK*

```
import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "https://api.kubik.my.id",
  apiKey: process.env.KUBIK_API_KEY!,
});

const result = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  size: "large",
  idempotencyKey: "quickstart-run-001",
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

console.log(result.run.status, result.run.selectedProvider, result.run.size, result.run.resources, result.run.costUsd);
```

*curl*

```
curl -X POST "https://api.kubik.my.id/v1/runs" \
  -H "Authorization: Bearer $KUBIK_API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: quickstart-run-001" \
  -d '{"command":"python3 -c '\''print(sum(range(1000)))'\''","runtime":"python","size":"large","wait":true}'
```

*Kubik CLI*

```
# Hosted Kubik; add KUBIK_BASE_URL for Self-Hosted (env vars match the SDK)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli run \
  --size large --runtime python --idempotency-key quickstart-run-001 \
  -- python3 -c 'print(sum(range(1000)))'
```

## First Session

Create a persistent Session handle with automatic disposal (await using), upload files to portable /tmp paths, run commands, and stream detached Session Commands.

> **Note: Portable /tmp workspace convention**
> Built-in Kubik demos and multi-provider examples write under /tmp (for example /tmp/hello.txt) because providers such as InstaBox run machines as non-root uid=1000(user) with root-owned / and no default /workspace directory.

Set shared Provider keys in the Convex deployment environment.

**Provider keys and BYOK headers**

| Provider | Deployment env vars | BYOK headers | Standalone package and runtime |
| --- | --- | --- | --- |
| Daytona | DAYTONA_API_KEY | X-Kubik-Daytona-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Blaxel | BL_API_KEY + BL_WORKSPACE | Use together: X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| InstaBox | INSTABOX_API_KEY | X-Kubik-Instabox-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Boxd | BOXD_API_KEY, BOXD_REGION (optional) | X-Kubik-Boxd-Key, X-Kubik-Boxd-Region (optional) | @boxd-sh/sdk |
| Luxor | LUXOR_API_KEY | X-Kubik-Luxor-Key | @luxorai/sandbox. Requires Node 22+ or Bun. |
| Modal | MODAL_TOKEN_ID + MODAL_TOKEN_SECRET, MODAL_ENVIRONMENT (optional) | Use together: X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret, X-Kubik-Modal-Environment (optional) | modal. Requires Node 22+ or Bun. |
| Vercel Sandbox | VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID | Use together: X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id | @vercel/sandbox. Requires Node 22.19+. Bun's undici shim does not support Dispatcher1Wrapper. |
| Fly.io Sprites | SPRITES_TOKEN | X-Kubik-Sprites-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Archil | ARCHIL_API_KEY + ARCHIL_REGION | Use together: X-Kubik-Archil-Key + X-Kubik-Archil-Region | disk (^1.22.0), the npm package for Archil's SDK. Requires Node 22.19+. Use the region that issued the API key. |
| boat.dev | BOAT_API_KEY | X-Kubik-Boat-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. No Preview URLs, Custom Images or xlarge Sandbox Size. |
| Smol Machines | SMOL_CLOUD_TOKEN | X-Kubik-Smolmachines-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Docker | KUBIK_DOCKER_ENABLED | None | No package. Requires a running Docker Engine. |

For trusted local commands, createKubikClient({ docker: true }) uses Docker Engine directly. Pin the Run to "docker" to avoid cloud failover. Containers share the host kernel and lack VM isolation.

Related: [Provider guide](https://kubik.my.id/docs/providers.md)

**Run a stateful session with file relay and detached command**

*TypeScript SDK*

```
import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "https://api.kubik.my.id",
  apiKey: process.env.KUBIK_API_KEY!,
});

// Omit byok when using an operator sessions-scoped key
await using session = await kubik.sessions.create({
  provider: "instabox",
  size: "large",
  ttlSeconds: 3600,
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY! },
});

await session.files.write("/tmp/hello.txt", "kubik-ok\n");
const text = await session.files.readText("/tmp/hello.txt");
console.log("File contents:", text.trim());

const cmd = await session.startCommand("cat /tmp/hello.txt && uname -a");
const finished = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

console.log("Exit code:", finished.command.exitCode);
```

*curl*

```
# Omit X-Kubik-* header when using an operator sessions-scoped key
SESSION_ID=$(curl -sS -X POST "https://api.kubik.my.id/v1/sessions" \
  -H "Authorization: Bearer $KUBIK_API_KEY" \
  -H "X-Kubik-Instabox-Key: $INSTABOX_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"provider":"instabox","size":"large","ttlSeconds":3600}' | jq -r '.session._id')

curl -sS -X PUT "https://api.kubik.my.id/v1/sessions/$SESSION_ID/files?path=%2Ftmp%2Fhello.txt" \
  -H "Authorization: Bearer $KUBIK_API_KEY" \
  --data-binary $'kubik-ok\n'

curl -sS -X POST "https://api.kubik.my.id/v1/sessions/$SESSION_ID/exec" \
  -H "Authorization: Bearer $KUBIK_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"command":"cat /tmp/hello.txt","runtime":"bash"}'

curl -sS -X POST "https://api.kubik.my.id/v1/sessions/$SESSION_ID/close" \
  -H "Authorization: Bearer $KUBIK_API_KEY" \
  -H "Content-Type: application/json" -d '{}'
```

*Kubik CLI*

```
# Remote BYOK is explicit: export KUBIK_BYOK_* (or use an operator sessions-scoped key)
export KUBIK_API_KEY=kbk_...
export KUBIK_BYOK_INSTABOX_API_KEY="$INSTABOX_API_KEY"

SESSION_ID=$(npx -y @kubik-dev/cli session create \
  --provider instabox --size large --ttl 3600 --json | jq -r '.session._id')

npx -y @kubik-dev/cli session write "$SESSION_ID" /tmp/hello.txt --in hello.txt
npx -y @kubik-dev/cli session exec "$SESSION_ID" 'cat /tmp/hello.txt && uname -a'
npx -y @kubik-dev/cli session close "$SESSION_ID"
```
