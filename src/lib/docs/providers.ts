import type { DocPage } from "./types";

export function getProvidersDocPage(): DocPage {
  return {
    slug: "providers",
    chapter: "03",
    kicker: "03 / Providers & BYOK",
    title: "Providers & BYOK",
    group: "Getting started",
    summary:
      "Compare cloud Providers and opt-in local Docker containers, then configure cloud credentials in the browser or over HTTP.",
    sections: [
      {
        id: "provider-catalog",
        title: "Supported Providers",
        blocks: [
          {
            kind: "paragraph",
            text: "Hosted Kubik offers Daytona, Blaxel, InstaBox, Boxd, Luxor, Modal, Vercel Sandbox, Fly.io Sprites, Archil, boat.dev and Smol Machines (kind real). Standalone clients and self-hosted Convex deployments can also enable Docker (kind local).",
          },
          {
            kind: "table",
            caption:
              "Verified provider size tables from packages/sdk/src/providers/catalog.ts",
            columns: [
              "Provider ID",
              "SDK or API",
              "Sandbox Sizes",
              "Default rate & billing model",
              "Capabilities",
            ],
            rows: [
              [
                "daytona",
                "REST (app.daytona.io + toolbox proxy)",
                "small to large",
                "$0.0666/hr (allocated)",
                "ports, pause, background",
              ],
              [
                "blaxel",
                "Blaxel REST API (fetch)",
                "small to medium",
                "$0.0830/hr (allocated)",
                "ports, background",
              ],
              [
                "instabox",
                "InstaBox REST API (fetch)",
                "small to large",
                "$0.0340/hr (allocated)",
                "ports, pause, background, gpu",
              ],
              [
                "boxd",
                "@boxd-sh/sdk",
                "small to xlarge",
                "$0.2060/hr (active-cpu)",
                "ports, pause, background",
              ],
              [
                "luxor",
                "@luxorai/sandbox",
                "small to xlarge",
                "$0.0666/hr (allocated)",
                "ports, pause, background",
              ],
              [
                "modal",
                "modal",
                "small to xlarge",
                "$0.1659/hr (allocated)",
                "ports, background, gpu",
              ],
              [
                "vercel",
                "@vercel/sandbox",
                "small to large",
                "$0.1704/hr (active-cpu)",
                "ports, background",
              ],
              [
                "sprites",
                "Sprites 2 REST API (fetch)",
                "small to xlarge",
                "$0.08225/hr (active-cpu)",
                "ports, background",
              ],
              [
                "archil",
                "disk (Archil SDK)",
                "small to xlarge",
                "$0.095/hr (allocated)",
                "ports, pause, background",
              ],
              [
                "boat",
                "boat.dev REST API (fetch)",
                "small to large",
                "$0.018/hr (allocated, small machine)",
                "background",
              ],
              [
                "smolmachines",
                "Smol Machines REST API (fetch)",
                "small to xlarge",
                "$0.07/hr (active-cpu)",
                "ports, pause, background",
              ],
              [
                "docker",
                "Docker Engine API",
                "small to xlarge",
                "$0/hr (allocated)",
                "background",
              ],
            ],
          },
          {
            kind: "paragraph",
            text: "Every Run, Race and Session can request a minimum Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). Each Provider's size table lists the vCPU, memory and hourly price it gives at each size, and routing uses only Providers that meet the request. Without a size, a Provider uses its default entry. GET /v1/providers returns each Provider's sizeTable and imageKind (oci, provider-template or none).",
          },
          {
            kind: "paragraph",
            text: "imageKind says how a Provider boots images. Daytona, Boxd, Modal, Fly.io Sprites, Archil, Smol Machines and opt-in Docker have imageKind oci and can boot Custom Image Sessions from pinned public images. Blaxel, InstaBox, Luxor and Vercel Sandbox are provider-template: they use Provider-managed templates and are skipped for Custom Images. boat.dev has imageKind none: it boots only its own Ubuntu image and is skipped for Custom Images. Blaxel cannot run a generic public image without a template built from its sandbox base image. Vercel Sandbox boots exclusively from Vercel Container Registry images (defaulting to the Ubuntu 26.04 universal image with Node 24, Python 3.14 and bash), not arbitrary public OCI registries. Modal pulls any public OCI reference with modal.images.fromRegistry and always runs containers as root (uid 0). Fly.io Sprites passes the reference as config.image_url for linux/amd64 and refuses a latest tag or an unpinned reference. Archil boots the reference as base_image on a linux/amd64 Firecracker microVM; a reference that cannot boot fails the create with a setup error and does not fail over. Smol Machines boots any public OCI image via source.type image on amd64 (defaulting to the digest-pinned docker.io/library/node:22-bookworm-slim image); a missing, private or unpullable image fails as a setup error without failing over. A Custom Image Session routes only to oci Providers, combined with any size filter, and returns 422 image_unsupported when none is available.",
          },
          {
            kind: "paragraph",
            text: "Modal Sandboxes size from 1 to 8 vCPU and 1 to 16 GB across the four Sandbox Sizes (default entry 1 vCPU / 1 GB at $0.1659/hr) and bill the full requested allocation every second (allocated). Modal has no pause capability: session.renewTtl() returns providerRenewed: false because the sandbox timeout is fixed at creation, capped at maxTtlSeconds (up to 24h), and Kubik's lease reaper enforces the active Session TTL.",
          },
          {
            kind: "paragraph",
            text: "Vercel Sandboxes run in iad1 with a fixed 2 GB RAM per vCPU ratio across small to large (default 1 vCPU / 2 GB at $0.1704/hr, small 1/2 at $0.1704/hr, medium 2/4 at $0.3408/hr, large 4/8 at $0.6816/hr; xlarge is omitted because Hobby caps sandboxes at 4 vCPU). Billing uses active-cpu ($0.128/vCPU-hr plus $0.0212/GB-hr provisioned memory in 1-minute minimum increments). Hobby includes 5 active CPU hours/month and caps session TTL at 45 minutes; requests for a longer Session fail over cleanly to the next eligible Provider. In Standalone mode, @vercel/sandbox@5.4.1 requires Node 22.19+ and does not run under Bun's undici shim (Dispatcher1Wrapper); Convex Node actions run Node 24.",
          },
          {
            kind: "paragraph",
            text: "Fly.io Sprites (Sprites 2, API version 2026-12-01) run in iad with a fixed 2 GB RAM per vCPU ratio across all four Sandbox Sizes (default entry and small 1/2 at $0.08225/hr, medium 2/4 at $0.1645/hr, large 4/8 at $0.329/hr, xlarge 8/16 at $0.658/hr). Billing uses active-cpu ($0.0385/vCPU-hr for CPU time used plus $0.021875/GB-hr for the memory the VM holds, billed per second with no minimum), so each listed price is the full-use worst case. Every Sprite is created with ephemeral_disk: true and deleted on every teardown path (a Sprite that still exists bills stored data), and the API caps one foreground command at 600 seconds. The adapter calls the REST API with plain fetch: Standalone mode needs no extra package on Node 20+, Bun or Convex, and nothing is added to externalPackages.",
          },
          {
            kind: "paragraph",
            text: 'Archil sandboxes are Firecracker microVMs that map 1:1 onto all four Sandbox Sizes (default entry and small 1/2 at $0.095/hr, medium 2/4 at $0.19/hr, large 4/8 at $0.38/hr, xlarge 8/16 at $0.76/hr). Billing is allocated ($0.055/vCPU-hr plus $0.020/GiB-hr, metered once per crossed UTC minute while the sandbox runs), so each listed price is the full-session cost at list rates; the root disk\'s storage is billed on top and cannot be attributed to one sandbox. Every sandbox is created with on_timeout: "delete" and idle_ttl_seconds: 0, so Archil itself removes a forgotten sandbox and its root disk when the TTL ends and a detached command is never paused for idling, and it is deleted on every teardown path. mounts is never sent, because a mounted disk outlives its sandbox and keeps billing. Commands run through Archil\'s SDK (the npm package disk) over its WebSocket process protocol; only the per-sandbox usage read uses plain fetch. Standalone mode loads the optional peer disk@^1.22.0, which needs Node 22.19+. Archil is the first Kubik Provider listed in convex.json ("node": { "externalPackages": ["disk"] }): Convex\'s bundler drops the named exports of the SDK\'s dynamic undici import when it splits chunks, and Convex only externalizes packages listed in the root package.json, so undici itself cannot be the entry.',
          },
          {
            kind: "paragraph",
            text: "boat.dev sandboxes are Linux VMs on bare metal with two machine sizes: small and medium map to the 2 vCPU / 4 GB machine at $0.018/hr, and the default entry and large map to the 4 vCPU / 8 GB machine at $0.036/hr. xlarge is not offered, so a request for it returns 422 size_unsupported. Billing is allocated per second while a sandbox runs, and a stopped sandbox bills nothing. The adapter calls the REST API with plain fetch, so Standalone mode needs no extra package on Node 20+, Bun or Convex. Every sandbox is created with noEnv: true, so the key owner's environment, tokens and in-sandbox API key never enter the VM, and with snapshots and monitoring off, a native TTL and an idempotency key, then deleted with a confirm header on every teardown path. Files and archives stage through a private guest directory and signed HTTPS URLs on box-node subdomains of boat.dev. Preview URLs are not offered: a preview request on a boat.dev Session returns 422 preview_unsupported. The Convex deployment can use BOAT_API_KEY for shared Runs, Races and Sessions under the shared rate limits, daily spend caps and visitor limits. Callers can send X-Kubik-Boat-Key for BYOK Runs, Sessions and Plans. Strict BYOK requests require a caller key. Standalone clients can use BOAT_API_KEY.",
          },
          {
            kind: "paragraph",
            text: "Smol Machines sandboxes are persistent microVMs running on Google Cloud in US regions (no region selector) across all four Sandbox Sizes: small (default entry, 1 vCPU / 2 GB) at $0.07/hr, medium (2 / 4) at $0.14/hr, large (4 / 8) at $0.28/hr and xlarge (8 / 16) at $0.56/hr. Billing uses active-cpu ($0.05/vCPU-hr active CPU plus $0.01/GB-hr memory in use, with a $0.02/hr running minimum), so each listed rate is the full-use worst case. Hosted Kubik supports both the shared SMOL_CLOUD_TOKEN deployment key on Convex and caller BYOK via X-Kubik-Smolmachines-Key on Sessions, Runs and Plan (strict byokOnly never falls back to the shared key); Standalone clients read SMOL_CLOUD_TOKEN or smolmachinesApiKey. The adapter calls https://api.smolmachines.com with plain fetch, so Standalone mode needs no extra package on Node 20+, Bun or Convex and nothing is added to externalPackages. Sandboxes boot the digest-pinned default image (docker.io/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e) or any pinned public OCI image on amd64. Preview URLs are signed, expiring port links for up to 16 ports per machine (explicit public access returns 422 preview_unsupported, and less than 60 seconds remaining on the Session returns 409 session_expired). Public Session file and archive transfers follow Kubik's 25 MiB cap (direct adapter archives support up to 64 MiB with size-scaled transfer deadlines). Smol Machines fixes a machine's hard TTL at creation, and on hosted Kubik that fixed TTL equals SESSION_MAX_TTL_SECONDS (default 4h; Standalone mode 24h), so session.renewTtl() returns providerRenewed: false while Kubik enforces the renewable Session deadline. A renewal that would cross the machine's fixed ceiling returns 409 conflict (Session has reached the Provider lifetime limit). Ambiguous or aborted creates reconcile by exact kubik- machine name before deleting, and every teardown deletes with ?includeUsage=true to capture settled per-machine cost.",
          },
          {
            kind: "paragraph",
            text: "A Luxor workspace that has never purchased credits can only reach common developer services, so commands that download from other hosts fail there.",
          },
        ],
      },
      {
        id: "local-docker",
        title: "Local Docker",
        blocks: [
          {
            kind: "callout",
            tone: "warning",
            title: "Use Docker for trusted workloads",
            text: "Each container shares the Docker host kernel and lacks VM isolation. Pin the Provider to docker to keep execution local. Automatic routing can send unpinned requests to paid cloud Providers.",
          },
          {
            kind: "paragraph",
            text: "Set KUBIK_DOCKER_ENABLED=1 in the Standalone process or self-hosted Convex deployment. The Standalone SDK also accepts createKubikClient({ docker: true }). DOCKER_HOST overrides the daemon endpoint and KUBIK_DOCKER_IMAGE overrides the default image. Neither enables Docker on its own. Docker has no BYOK header.",
          },
          {
            kind: "paragraph",
            text: "Docker defaults to small (1 vCPU and 2 GB). Bash Runs and Sessions use debian:bookworm-slim, Python Runs use python:3.12-slim and Node Runs use node:22-slim. An explicit Session image takes priority over the default. The Engine pulls missing images on first use.",
          },
        ],
      },
      {
        id: "session-byok",
        title: "Provider keys (BYOK)",
        blocks: [
          {
            kind: "paragraph",
            text: "When deployment-level shared budgets are exhausted or you want isolated billing, enter your own credentials in the header BYOK drawer. Keys remain strictly in browser sessionStorage and travel per request directly into Convex Node actions with byokOnly: true (never written to Convex tables, run logs, or scheduled action arguments).",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Strict byokOnly barrier",
                text: "When BYOK credentials are active for a request, adapters refuse to fall back to shared server environment variables.",
              },
              {
                label: "Visibility default",
                text: 'BYOK runs and sessions default to visibility: "private" under workspace owner isolation so other visitors cannot read logs or touch your sandboxes.',
              },
            ],
          },
          {
            kind: "actions",
            items: [
              {
                label: "Open Provider keys (BYOK)",
                target: { type: "byok" },
              },
            ],
          },
        ],
      },
      {
        id: "byok-http-headers",
        title: "BYOK HTTP headers",
        blocks: [
          {
            kind: "paragraph",
            text: "Pass stateless BYOK headers on HTTP API Runs, Sessions and Plans directly or via the byok option in @kubik-dev/sdk. Races always use shared keys. Self-serve keys with sessions:demo scope require at least one complete provider credential set via X-Kubik-* headers to create real-provider Sessions.",
          },
          {
            kind: "table",
            caption: "Allowed CORS BYOK headers parsed by convex/http.ts",
            columns: ["Header name", "Provider", "Required pair / notes"],
            rows: [
              ["X-Kubik-Daytona-Key", "daytona", "Single API key"],
              [
                "X-Kubik-Blaxel-Key",
                "blaxel",
                "Must be paired with X-Kubik-Blaxel-Workspace",
              ],
              [
                "X-Kubik-Blaxel-Workspace",
                "blaxel",
                "Workspace slug matching Blaxel key",
              ],
              ["X-Kubik-Instabox-Key", "instabox", "Single API key"],
              ["X-Kubik-Boxd-Key", "boxd", "Single API key"],
              [
                "X-Kubik-Boxd-Region",
                "boxd",
                "Optional region override alongside Boxd key",
              ],
              ["X-Kubik-Luxor-Key", "luxor", "Single API key"],
              [
                "X-Kubik-Modal-Token-Id",
                "modal",
                "Token id (ak-...); must be paired with X-Kubik-Modal-Token-Secret",
              ],
              [
                "X-Kubik-Modal-Token-Secret",
                "modal",
                "Token secret (as-...); must be paired with X-Kubik-Modal-Token-Id",
              ],
              [
                "X-Kubik-Modal-Environment",
                "modal",
                "Optional Modal environment; requires both token headers",
              ],
              [
                "X-Kubik-Vercel-Token",
                "vercel",
                "Access token (vcp_/vci_/vca_/vcr_/vck_); all three Vercel headers required together",
              ],
              [
                "X-Kubik-Vercel-Team-Id",
                "vercel",
                "Team ID (team_...); all three Vercel headers required together",
              ],
              [
                "X-Kubik-Vercel-Project-Id",
                "vercel",
                "Project ID (prj_...); all three Vercel headers required together",
              ],
              [
                "X-Kubik-Sprites-Key",
                "sprites",
                "Single Fly.io Sprites organization token (fm2_...)",
              ],
              [
                "X-Kubik-Archil-Key",
                "archil",
                "API key (key-...); must be paired with X-Kubik-Archil-Region",
              ],
              [
                "X-Kubik-Archil-Region",
                "archil",
                "Region the key was created in (aws-us-east-1, aws-us-west-2 or aws-eu-west-1); must be paired with X-Kubik-Archil-Key",
              ],
              [
                "X-Kubik-Boat-Key",
                "boat",
                "boat.dev API key for per-request BYOK.",
              ],
              [
                "X-Kubik-Smolmachines-Key",
                "smolmachines",
                "Single Smol Machines API key (smk_...) for Sessions, Runs and Plan",
              ],
            ],
          },
        ],
      },
      {
        id: "filesystem-notes",
        title: "Non-root sandbox & adapter notes",
        blocks: [
          {
            kind: "bullets",
            items: [
              {
                label: "Daytona",
                text: "Pure REST on fetch through the pinned control plane and validated toolbox proxy; pre-creates parent directories on uploadFile and checks remote byte counts before download.",
              },
              {
                label: "Blaxel",
                text: "Pure REST on fetch with per-request Authorization, X-Blaxel-Workspace and Blaxel-Version headers, so shared and BYOK credentials never meet in global state.",
              },
              {
                label: "InstaBox",
                text: "Runs machines as uid=1000(user) with home /data/home and world-writable /tmp. Prefer /tmp/... over /workspace/... for portable scripts.",
              },
              {
                label: "Boxd",
                text: "Uses machines.fs binary transfers and POSIX-safe base64 shell piping for archive packing, checking remote file sizes prior to transfer.",
              },
              {
                label: "Luxor",
                text: "Uses @luxorai/sandbox with an explicit key and baseUrl, sizes from small to xlarge, user tenki for /tmp file access, and session.close() on every end path. Sessions enable inbound traffic for public Preview URLs. Runs keep inbound disabled. Existing Sessions with inbound disabled return 422 preview_unsupported. Shared key LUXOR_API_KEY; per-request key X-Kubik-Luxor-Key.",
              },
              {
                label: "Modal",
                text: "Uses the modal SDK with a strict token pair: the adapter requires both MODAL_TOKEN_ID and MODAL_TOKEN_SECRET and never passes a partial pair, so a missing half can never silently fall back to operator env vars. Sandboxes boot from modal.images.fromRegistry references (or the pinned default image) under the kubik-sandboxes App, transfer files through sb.filesystem (read up to 5 GiB) and run detached Session Commands with the same setsid -f guest helpers as Boxd. The sandbox timeout is fixed at creation (up to 24h) and renewTtl returns providerRenewed: false, so Kubik's lease reaper enforces the active TTL. Shared keys MODAL_TOKEN_ID + MODAL_TOKEN_SECRET with optional MODAL_ENVIRONMENT; per-request BYOK uses X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret.",
              },
              {
                label: "Vercel Sandbox",
                text: "Uses @vercel/sandbox@5.4.1 with a strict 3-field credential set (VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID) pinned to api.vercel.com and region iad1; any partial set is treated as unconfigured so missing fields never fall back to operator env vars or CLI logins. Sandboxes boot the Ubuntu 26.04 universal image (Node 24, Python 3.14, bash) with persistent: false so zero snapshots are left behind, and teardown calls stop() instead of delete() so getUsageByRef can read active-cpu meters (exact: false). Supports native renewTtl via extendTimeout and background detached commands. Requires Node 22.19+ in Standalone mode (does not load under Bun's undici shim). Per-request BYOK requires X-Kubik-Vercel-Token, X-Kubik-Vercel-Team-Id and X-Kubik-Vercel-Project-Id together.",
              },
              {
                label: "Fly.io Sprites",
                text: "Calls the Sprites 2 REST API (Sprites-Api-Version: 2026-12-01) with plain fetch pinned to api.sprites.dev, so there is no Provider SDK or optional peer package and nothing is added to externalPackages; the same adapter runs on Node 20+, Bun and in Convex Node actions. One token (SPRITES_TOKEN) is the whole credential. Every Sprite is created with its max_cpus and max_ram_gb pinned, an ephemeral disk and an idle timeout matched to its lifetime, then deleted on every teardown path. renewTtl is native: it takes a keep-awake lease of up to one hour, never shortening an active one, and returns providerRenewed: true for a TTL of up to one hour and false with a note above that. getUsageByRef reads the settled per-Sprite usage report and prices it at list rates, so it returns exact: false and null until the report is final. Per-request BYOK uses X-Kubik-Sprites-Key.",
              },
              {
                label: "Archil",
                text: "Uses Archil's SDK (the npm package disk@^1.22.0, an optional peer loaded only when Archil is routed to; Node 22.19+ in Standalone mode) with the key and its region passed explicitly on every client, so the SDK's ARCHIL_API_KEY and ARCHIL_REGION fallbacks and its process-wide default client are never used. A key is bound to the region it was created in, so both are required together and a partial pair is rejected instead of being completed from the operator environment. Every sandbox is created with on_timeout: \"delete\", idle_ttl_seconds: 0, a bounded max_ttl_seconds, a kubik- name prefix and no mounts, then deleted on every teardown path; any create failure also sweeps the sandbox's unique name, because a sandbox whose image fails to boot is not reaped promptly. Commands run through bash -c with the command passed in env, so no quoting layer can alter it, and a non-zero exit is classified from its exit code. Detached Session Commands use the shared file-backed guest scripts, since a detached process does not keep a sandbox awake. Files and archives move through the SDK's process stdio with a 10 minute bound and one retry when the process socket drops. renewTtl is native (POST .../timeout, capped at 36 hours after the sandbox's session started) and returns providerRenewed: false with a note when the plan's TTL cap refuses it. getUsageByRef reads the per-sandbox usage endpoint, which reports Archil's own USD cost for compute only (exact: true) and is read before the sandbox is deleted; it returns null when a Session never crossed a UTC minute boundary and so accrued nothing. Per-request BYOK requires X-Kubik-Archil-Key and X-Kubik-Archil-Region together.",
              },
              {
                label: "boat.dev",
                text: "Calls the boat.dev REST API with plain fetch pinned to https://boat.dev/api/v1, so there is no Provider SDK or optional peer package and nothing is added to externalPackages; the same adapter runs on Node 20+, Bun and in Convex Node actions. Convex and Standalone clients read BOAT_API_KEY. Hosted BYOK requests use only the caller's X-Kubik-Boat-Key. Every sandbox is created with noEnv: true, snapshots: false, monitoring: false, a kubik-<uuid> name, a kubik label and an Idempotency-Key, so a retried create never makes a second billed sandbox and the key owner's environment never enters the VM. Commands run as env -u ASCII_TOKEN -- bash -c, and foreground exec is a detached command under a guest timeout, so the in-sandbox hosting token is never visible to user code. Files and archives stage through an owner-only mktemp directory and signed HTTPS URLs on box-node subdomains of boat.dev that never receive the bearer key. A failed create is recovered by replaying the POST with the same idempotency key and then listing by name and label, and the delete always sends X-Ascii-Confirm-Delete with the exact target ID. getUsageByRef reports boat.dev's post-delete meter as exact and returns null until the sandbox is gone.",
              },
              {
                label: "Smol Machines",
                text: "Calls the Smol Cloud REST API with plain fetch pinned to https://api.smolmachines.com (never reading SMOL_CLOUD_URL or saved CLI logins), so there is no Provider SDK or optional peer package and nothing is added to externalPackages; the same adapter runs on Node 20+, Bun and in Convex Node actions. Hosted Kubik reads shared SMOL_CLOUD_TOKEN on Convex or caller BYOK X-Kubik-Smolmachines-Key on Sessions, Runs and Plan (strict byokOnly never falls back to SMOL_CLOUD_TOKEN); Standalone clients read SMOL_CLOUD_TOKEN. Every machine is created with ephemeral: true, autoStopSeconds: 0, smol.recovery: off, explicit resources (vCPU and memoryMb across small to xlarge in US regions), a kubik-<uuid> name, and either the digest-pinned default Node 22 Debian image or a pinned public OCI custom image. Foreground exec uses resumable execs with DELETE on abort or timeout; detached Session Commands use native jobs wrapped in a process group with TERM/KILL escalation and explicit output gap reporting. File and archive transfers check that the machine is still started (so calls never wake a stopped machine), probe remote file sizes before downloading, and scale transfer timeouts with payload size (25 MiB public Session cap, 64 MiB direct adapter archive cap). Because Smol Machines fixes ttlSeconds at creation, renewTtl returns providerRenewed: false while Kubik enforces the Session deadline. Ambiguous or aborted creates reconcile by exact machine name via GET /v1/machines?name=..., and teardown calls DELETE /v1/machines/{id}?includeUsage=true so getUsageByRef reports exact settled per-machine cost.",
              },
            ],
          },
        ],
      },
      {
        id: "provider-preview-urls",
        title: "Provider behavior for Preview URLs",
        blocks: [
          {
            kind: "paragraph",
            text: "The Kubik HTTP API sends Cache-Control: no-store on 200 preview responses. boat.dev Sessions do not support Preview URLs.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Daytona",
                text: "Auto uses signed access. Explicit public access enables public access across the entire sandbox.",
              },
              {
                label: "Blaxel",
                text: "Auto uses signed access. Private and public ports use distinct Preview URLs. The signed expiry comes from the Provider.",
              },
              {
                label: "InstaBox",
                text: "Auto uses signed access and rotates the port token with rotateToken: true, invalidating earlier signed links for that port. A signed link returns a 303 redirect with a cookie. Browsers handle it automatically. Programmatic clients must retain the cookie across the redirect. Ports below 1024 and reserved desktop or Orca control ports return 422 preview_unsupported.",
              },
              {
                label: "Boxd",
                text: "Preview URLs are public. After creation, proxy DNS can take about 18 seconds to resolve.",
              },
              {
                label: "Luxor",
                text: "Preview URLs are public and have native expiry. The ports capability is available on newly created Sessions.",
              },
              {
                label: "Modal",
                text: "Preview URLs are signed connect tokens for any port from 1 to 65535, created on demand for a running sandbox with no upfront port declaration. Auto and signed access both use them; explicit public access returns 422 preview_unsupported. Signed links carry no native expiry (expiresAt is null) and stay valid for the Session lifetime, so treat them as credentials.",
              },
              {
                label: "Vercel Sandbox",
                text: "Preview URLs are dynamic public HTTPS links (*.vercel.run) registered on demand via sandbox.update({ ports }) without recreating the sandbox (up to 15 ports at once). Auto and public access both return them with expiresAt: null; explicit signed access returns 422 preview_unsupported.",
              },
              {
                label: "Fly.io Sprites",
                text: "Preview URLs are public HTTPS links (*.sprites.app). Auto and public access register the port as a service on the running Sprite, without recreating it (up to 31 preview ports), and return the link with expiresAt: null. Explicit signed access returns 422 preview_unsupported.",
              },
              {
                label: "Archil",
                text: "Preview URLs are public HTTPS links (*.archil.app) exposed on demand on the running sandbox, without recreating it, and returned with expiresAt: null. Archil's private access takes a port token in the X-Archil-Token header, which a browser cannot send when opening a URL, so explicit signed access returns 422 preview_unsupported.",
              },
              {
                label: "boat.dev",
                text: "Preview URLs are not offered. Any preview request on a boat.dev Session returns 422 preview_unsupported, because boat.dev's hosted port URLs did not pass the live reachability probe.",
              },
              {
                label: "Smol Machines",
                text: "Preview URLs are signed, expiring port links (https://p<port>-<token>.apps.smolmachines.com) published on demand for up to 16 ports per machine without recreating it. Auto and signed access return a signed link with native expiresAt (ttlSeconds clamped to 60 to 3600 and capped by remaining Session time; less than 60 seconds left returns 409 session_expired). Explicit public access returns 422 preview_unsupported. Treat signed links as credentials and never send your Smol API key to a preview URL.",
              },
              {
                label: "Docker",
                text: "Docker publishes no host ports and has no Preview URLs. Require ports when you need a link.",
              },
            ],
          },
        ],
      },
      {
        id: "run-explanations",
        title: "Run Explanations",
        blocks: [
          {
            kind: "paragraph",
            text: "Finished Runs in Mission Control and the landing page Quick Run result can request a Run Explanation written by Nebius Token Factory using the model from NEBIUS_MODEL_ID. If that model does not start answering, the call is retried once on NEBIUS_FALLBACK_MODEL_ID when set, and the badge names the model that answered. The answer is saved once per Run and reused for every viewer; failed calls are not saved and can be retried. Limits are 10 per hour and 30 per day per owner, 2,000 per day globally, and a daily USD cap set by EXPLANATION_DAILY_BUDGET_CAP_USD (default 2.00). The Explain control is hidden when NEBIUS_API_KEY or NEBIUS_MODEL_ID is missing.",
          },
        ],
      },
    ],
  };
}
