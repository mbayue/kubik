import type { DocPage } from "./types";

export function getQuickstartDocPage(base: string): DocPage {
  return {
    slug: "quickstart",
    chapter: "01",
    kicker: "01 / Quickstart",
    title: "Quickstart",
    group: "Getting started",
    summary:
      "Route Runs and Sessions on hosted Kubik or try Docker in Standalone mode.",
    sections: [
      {
        id: "what-kubik-routes",
        title: "What Kubik routes",
        blocks: [
          {
            kind: "paragraph",
            text: "Runs get a fresh sandbox per Attempt and tear it down afterwards. Sessions keep one sandbox across commands and file transfers until closed or the TTL ends.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Runs & Races",
                text: "Use ephemeral Runs for stateless commands and compare latency and cost in Races across 2 to 4 Providers.",
              },
              {
                label: "Stateful Sessions",
                text: "Use kubik.sessions when multiple commands, builds, dev servers, or browser test suites share a filesystem across minutes or hours.",
              },
              {
                label: "Sandbox Sizes",
                text: "Runs, Races and Sessions take an optional Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum; Kubik routes only to Providers that meet it and returns the size and resources actually given. On kubik.my.id, shared keys can use up to large; xlarge needs BYOK keys.",
              },
              {
                label: "Tracked Sandbox Leases",
                text: "Every Attempt and Session owns a Sandbox Lease. Kubik reaps the sandbox when its TTL ends and retries failed cleanup.",
              },
            ],
          },
        ],
      },
      {
        id: "explore-without-signup",
        title: "Try the live workspace without signup",
        blocks: [
          {
            kind: "paragraph",
            text: "Kubik requires no account or login: each browser stores a local workspace token (kubik_owner_secret) hashed via SHA-256 on Convex so your private BYOK runs, routing policies, fault toggles, and API keys stay isolated while public UI demos remain inspectable read-only.",
          },
          {
            kind: "actions",
            items: [
              {
                label: "Open Mission Control",
                target: { type: "view", view: "console" },
              },
              {
                label: "Open Race Playground",
                target: { type: "view", view: "race" },
              },
              {
                label: "Provider keys (BYOK)",
                target: { type: "byok" },
              },
            ],
          },
        ],
      },
      {
        id: "create-api-key",
        title: "Generate an API key",
        blocks: [
          {
            kind: "paragraph",
            text: 'Create a hashed kbk_ Bearer token from Routing & SDK (self-serve workspace keys carry ["runs", "sessions:demo"] scopes and require stateless X-Kubik-* BYOK headers to launch real Sessions) or mint an operator key with full deployment-credential session access via Convex CLI.',
          },
          {
            kind: "code",
            title: "Mint an operator key (Convex CLI)",
            code: `npx convex run apiKeys:internalCreateApiKey '{"name":"prod-agent","scopes":["runs","sessions"]}'`,
          },
          {
            kind: "actions",
            items: [
              {
                label: "Manage keys in Routing & SDK",
                target: { type: "view", view: "routing" },
              },
            ],
          },
        ],
      },
      {
        id: "first-ephemeral-run",
        title: "First ephemeral run",
        blocks: [
          {
            kind: "paragraph",
            text: "Execute a single command through the active workspace Routing Policy using the zero-dependency @kubik-dev/sdk package, the machine-first kubik CLI, or plain curl.",
          },
          {
            kind: "code",
            title: "Run an ephemeral command",
            tabs: [
              {
                label: "TypeScript SDK",
                code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${base}",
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

console.log(result.run.status, result.run.selectedProvider, result.run.size, result.run.resources, result.run.costUsd);`,
              },
              {
                label: "curl",
                code: `curl -X POST "${base}/v1/runs" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: quickstart-run-001" \\
  -d '{"command":"python3 -c '\\''print(sum(range(1000)))'\\''","runtime":"python","size":"large","wait":true}'`,
              },
              {
                label: "Kubik CLI",
                code: `# Hosted Kubik; add KUBIK_BASE_URL for Self-Hosted (env vars match the SDK)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli run \\
  --size large --runtime python --idempotency-key quickstart-run-001 \\
  -- python3 -c 'print(sum(range(1000)))'`,
              },
            ],
          },
        ],
      },
      {
        id: "first-stateful-session",
        title: "First Session",
        blocks: [
          {
            kind: "paragraph",
            text: "Create a persistent Session handle with automatic disposal (await using), upload files to portable /tmp paths, run commands, and stream detached Session Commands.",
          },
          {
            kind: "callout",
            tone: "note",
            title: "Portable /tmp workspace convention",
            text: "Built-in Kubik demos and multi-provider examples write under /tmp (for example /tmp/hello.txt) because providers such as InstaBox run machines as non-root uid=1000(user) with root-owned / and no default /workspace directory.",
          },
          {
            kind: "callout",
            tone: "note",
            title: "Provider keys and BYOK headers",
            text: "Shared deployment keys live in Convex env vars (DAYTONA_API_KEY, BL_API_KEY + BL_WORKSPACE, INSTABOX_API_KEY, BOXD_API_KEY, LUXOR_API_KEY, MODAL_TOKEN_ID + MODAL_TOKEN_SECRET with optional MODAL_ENVIRONMENT, VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID, SPRITES_TOKEN, ARCHIL_API_KEY + ARCHIL_REGION, SMOL_CLOUD_TOKEN). boat.dev has no shared deployment key: hosted Kubik is BYOK only for it, so BOAT_API_KEY is read only by Standalone clients. Per-request BYOK uses X-Kubik-Daytona-Key, X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace, X-Kubik-Instabox-Key, X-Kubik-Boxd-Key, X-Kubik-Luxor-Key, X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret, X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id (all three required together), X-Kubik-Sprites-Key, X-Kubik-Archil-Key + X-Kubik-Archil-Region (both required together, because an Archil key is bound to its region), X-Kubik-Smolmachines-Key, or X-Kubik-Boat-Key (required for hosted boat.dev Runs and Sessions, which offer no Preview URLs, Custom Images or the xlarge Sandbox Size). Standalone mode needs the matching SDK package for each cloud Provider, including @luxorai/sandbox for Luxor, modal for Modal (both require Node 22+ or Bun), @vercel/sandbox for Vercel Sandbox (requires Node 22.19+; does not load under Bun's undici shim), and disk for Archil (requires Node 22.19+; disk is the generic npm name of Archil's SDK). Fly.io Sprites, boat.dev and Smol Machines need no extra package: their adapters call the REST API with plain fetch on Node 20+, Bun or Convex. For trusted local commands, createKubikClient({ docker: true }) uses Docker Engine directly. Pin the Run to docker to avoid cloud failover. Containers share the host kernel and lack VM isolation.",
          },
          {
            kind: "code",
            title:
              "Run a stateful session with file relay and detached command",
            tabs: [
              {
                label: "TypeScript SDK",
                code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${base}",
  apiKey: process.env.KUBIK_API_KEY!,
});

// Omit byok when using an operator sessions-scoped key
await using session = await kubik.sessions.create({
  provider: "instabox",
  size: "large",
  ttlSeconds: 3600,
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY! },
});

await session.files.write("/tmp/hello.txt", "kubik-ok\\n");
const text = await session.files.readText("/tmp/hello.txt");
console.log("File contents:", text.trim());

const cmd = await session.startCommand("cat /tmp/hello.txt && uname -a");
const finished = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

console.log("Exit code:", finished.command.exitCode);`,
              },
              {
                label: "curl",
                code: `# Omit X-Kubik-* header when using an operator sessions-scoped key
SESSION_ID=$(curl -sS -X POST "${base}/v1/sessions" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "X-Kubik-Instabox-Key: $INSTABOX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"provider":"instabox","size":"large","ttlSeconds":3600}' | jq -r '.session._id')

curl -sS -X PUT "${base}/v1/sessions/$SESSION_ID/files?path=%2Ftmp%2Fhello.txt" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  --data-binary $'kubik-ok\\n'

curl -sS -X POST "${base}/v1/sessions/$SESSION_ID/exec" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"command":"cat /tmp/hello.txt","runtime":"bash"}'

curl -sS -X POST "${base}/v1/sessions/$SESSION_ID/close" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" -d '{}'`,
              },
              {
                label: "Kubik CLI",
                code: `# Remote BYOK is explicit: export KUBIK_BYOK_* (or use an operator sessions-scoped key)
export KUBIK_API_KEY=kbk_...
export KUBIK_BYOK_INSTABOX_API_KEY="$INSTABOX_API_KEY"

SESSION_ID=$(npx -y @kubik-dev/cli session create \\
  --provider instabox --size large --ttl 3600 --json | jq -r '.session._id')

npx -y @kubik-dev/cli session write "$SESSION_ID" /tmp/hello.txt --in hello.txt
npx -y @kubik-dev/cli session exec "$SESSION_ID" 'cat /tmp/hello.txt && uname -a'
npx -y @kubik-dev/cli session close "$SESSION_ID"`,
              },
            ],
          },
        ],
      },
    ],
  };
}
