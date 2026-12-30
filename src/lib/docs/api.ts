import type { DocPage } from "./types";

export function getApiDocPage(base: string): DocPage {
  return {
    slug: "api",
    chapter: "05",
    kicker: "05 / HTTP API reference",
    title: "HTTP API reference",
    group: "Core platform",
    summary:
      "Complete reference for all 23 /v1/* HTTP endpoints, Bearer key scopes, ownership enforcement, and KubikError JSON envelopes.",
    sections: [
      {
        id: "auth-and-scopes",
        title: "Authentication, scopes & ownership",
        blocks: [
          {
            kind: "paragraph",
            text: `Every HTTP request targets ${base} and authenticates with Authorization: Bearer kbk_... (verified by SHA-256 hash against apiKeys). API routes strictly enforce doc.apiKeyId === auth.apiKeyId across runs, races, and sessions, returning 403 forbidden on cross-key resource access.`,
          },
          {
            kind: "table",
            caption: "API key scopes and issuance paths",
            columns: ["Scope", "Issued via", "Allowed capabilities"],
            rows: [
              [
                "runs",
                "UI (/routing) & CLI",
                "Submit POST /v1/runs and POST /v1/races (provider reads, route preview, and owner-checked Run/Race inspection/kill accept any valid kbk_ key)",
              ],
              [
                "sessions:demo",
                "UI (/routing) default",
                "Create/manage Sessions only when valid X-Kubik-* BYOK headers are provided (stateless caller billing)",
              ],
              [
                "sessions",
                "Operator CLI (internalCreateApiKey)",
                "Create/manage Sessions using shared deployment provider keys (hidden from public UI lists)",
              ],
            ],
          },
          {
            kind: "paragraph",
            text: "In Remote mode, BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. A BYOK Run uses only the Providers your keys unlock and needs wait: true, because Kubik never stores BYOK credentials (see Security & self-hosting).",
          },
          {
            kind: "actions",
            items: [
              {
                label: "Open Security & self-hosting",
                target: { type: "doc", slug: "security" },
              },
            ],
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Idempotency-Key",
                text: "HTTP endpoints read only the Idempotency-Key request header on POST /v1/runs, POST /v1/races, POST /v1/sessions, and POST /v1/sessions/:id/commands (@kubik-dev/sdk sets that header automatically from its idempotencyKey option).",
              },
              {
                label: "visibility flag",
                text: 'SDK and HTTP resources default to "private". Pass "visibility": "public" in JSON bodies to make a Run, Race, or Session inspectable read-only in Mission Control.',
              },
            ],
          },
        ],
      },
      {
        id: "runs-and-routing-endpoints",
        title: "Runs, Races & Routing endpoints",
        blocks: [
          {
            kind: "endpoints",
            items: [
              {
                method: "GET",
                path: "/v1/providers",
                scope: "any valid kbk_ key",
                summary:
                  "List visible Providers, their kind, default and per-size pricing, size tables, image kind, median latencies and Cooldown state.",
              },
              {
                method: "POST",
                path: "/v1/route-preview",
                scope: "any valid kbk_ key",
                summary:
                  "Compute ordered candidate providers and cost/boot estimates for an optional Sandbox Size without provisioning a sandbox.",
                notes:
                  "Body: { provider?, policy?, size?, expectedSeconds? } · Response includes the requested size and the resources given.",
              },
              {
                method: "POST",
                path: "/v1/plan",
                scope: "any valid kbk_ key",
                summary:
                  "Plan where a Run, Race or Session would be placed without creating anything. Always returns HTTP 200 with { ok, reason, message, kind, strategy, placement, fallbacks, estimatedCostUsd, quickFallbackMs, walk }, even when nothing can be placed.",
                notes:
                  "Body: { kind? (run, race or session), provider?, providers? (race), policy?, size?, require?, image? (session), ttlSeconds? (session), expectedSeconds? } · BYOK headers (X-Kubik-<Id>-Key, X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret for modal, or X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id for vercel) apply when kind is run or session · Malformed input returns 400 bad_request",
              },
              {
                method: "POST",
                path: "/v1/runs",
                scope: "runs",
                summary:
                  "Submit an ephemeral Run. With wait: true (default), polls up to 45s and returns 200 if terminal, or HTTP 202 with { runId, status } if still running. With X-Kubik-* BYOK headers the Run executes on your Providers within the request and returns 200.",
                notes:
                  "Header: Idempotency-Key?, X-Kubik-* BYOK? · Body: { command, runtime?, provider?, policy?, size?, require?, timeoutSeconds?, visibility?, wait? } · With BYOK, wait: false or an incomplete key set returns 400 bad_request, and pinning a Provider outside the set returns 403 forbidden",
              },
              {
                method: "GET",
                path: "/v1/runs/:id",
                scope: "any valid kbk_ key (owner-checked)",
                summary:
                  "Fetch Run detail, Attempts, Leases, and ordered logs with optional ?afterSeq=N cursor.",
              },
              {
                method: "POST",
                path: "/v1/runs/:id/kill",
                scope: "any valid kbk_ key (owner-checked)",
                summary:
                  "Idempotent kill switch terminating an in-flight Run and tearing down its Sandbox Lease.",
              },
              {
                method: "POST",
                path: "/v1/races",
                scope: "runs",
                summary:
                  "Launch a parallel 2-to-4 provider Race running the same command across distinct providers. Every lane must support the requested Sandbox Size.",
                notes:
                  "Header: Idempotency-Key? · Body: { command, runtime?, providers[], size?, require?, presetId?, timeoutSeconds?, visibility? }",
              },
              {
                method: "GET",
                path: "/v1/races/:id",
                scope: "any valid kbk_ key (owner-checked)",
                summary:
                  "Read Race progress, Fastest and Cheapest winners, per-provider telemetry, and the size each lane got.",
              },
            ],
          },
          {
            kind: "paragraph",
            text: 'Hosted kubik.my.id lists only cloud Providers (kind: "real"). A self-hosted operator can opt in to docker (kind: "local", imageKind: "oci", $0). Its containers share the Docker host kernel and lack VM isolation. Check GET /v1/providers before pinning docker. Docker Sessions require sessions scope without BYOK. No request header or body field configures the daemon. Docker cannot issue Preview URLs.',
          },
          {
            kind: "paragraph",
            text: "POST /v1/route-preview, POST /v1/runs, POST /v1/races and POST /v1/sessions accept an optional size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum. Responses include the requested size and resources: { vcpu, memoryGb } actually given. Providers that cannot meet the size are skipped; if none fits, the request returns 422 size_unsupported with details: { size, providers: [{ id, sizes }] }. Reusing an Idempotency-Key with a different size returns 409 idempotency_conflict.",
          },
          {
            kind: "paragraph",
            text: "POST /v1/sessions also accepts an optional image: a pinned public OCI reference with an explicit tag other than latest, or an @sha256 digest (at most 512 characters). It needs a sessions-scoped key or BYOK headers, and only Providers with image kind oci (Daytona, Boxd, Modal, Fly.io Sprites, Archil, Smol Machines and opt-in self-hosted Docker) can serve it. A malformed or unpinned image returns 400 bad_request; if no configured Provider takes images, or the pinned Provider does not, the request returns 422 image_unsupported with details: { image, providers } listing the oci Providers. Size and image filters combine. Reusing an Idempotency-Key with a different image returns 409 idempotency_conflict. The Session response includes image.",
          },
          {
            kind: "paragraph",
            text: "POST /v1/runs, POST /v1/races and POST /v1/sessions also accept an optional require: an array of capabilities (ports, pause, background, gpu, fault-injection, custom-image) that every routed Provider must offer. Providers missing any are skipped, including pinned Providers and every Race lane. An unknown capability or a non-array value returns 400 bad_request. If no Provider qualifies, the request returns 422 capabilities_unsupported with details: { require, providers: [{ id, capabilities }] }. custom-image is offered by Providers with image kind oci. Route Preview ignores require; use POST /v1/plan to check it.",
          },
          {
            kind: "paragraph",
            text: "POST /v1/sessions, POST /v1/sessions/:id/exec and POST /v1/sessions/:id/commands also accept optional env and secrets objects mapping variable names to string values. Names must match /^[A-Za-z_][A-Za-z0-9_]*$/; reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others) are rejected; values must be NUL-free strings; env and secrets keys must not overlap; and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Violations return 400 bad_request naming only the variable, never a value. Convex persists only envNames, secretNames and an internal envHash, so responses and logs never contain secret values. Reusing an Idempotency-Key with a different env or secrets payload returns 409 idempotency_conflict.",
          },
          {
            kind: "paragraph",
            text: "POST /v1/plan takes the same inputs as a create and answers without creating anything. ok is true when the request can be placed. reason is ok, no_provider, budget_exceeded, size_unsupported, image_unsupported, capabilities_unsupported, ttl_unsupported (ttlSeconds above the Session maximum, where POST /v1/sessions clamps instead), byok_required (a Session from a sessions:demo key without BYOK headers, or a pinned Provider that your BYOK headers do not unlock) or all_in_cooldown, so a plan that fails reports the same reason the matching create would return as a 422 where one exists. A runs-only key planning a Session gets 403 forbidden, like POST /v1/sessions. placement is the Provider that would take the request, fallbacks are the next candidates in order, and walk lists every Provider with verdict eligible or skipped plus the skip reason (unconfigured, sessions_unsupported, budget_exceeded, byok_required, size_unsupported, image_unsupported, capabilities_unsupported, cooldown, not_pinned, not_in_race, not_in_chain). For kind race, pass providers (2 to 4 distinct IDs); the plan is placeable only when every lane is.",
          },
        ],
      },
      {
        id: "sessions-endpoints",
        title: "Stateful Sessions endpoints",
        blocks: [
          {
            kind: "endpoints",
            items: [
              {
                method: "POST",
                path: "/v1/sessions",
                scope: "sessions (or sessions:demo + BYOK)",
                summary:
                  "Provision and wait for a stateful Session sandbox, tracking TTL lease and initial state. An optional size and an optional Custom Image (image) are fixed for the Session's whole life, and an optional require lists capabilities every routed Provider must offer. Optional env and secrets maps inject environment variables; only their names (envNames, secretNames) are persisted.",
                notes:
                  "Header: Idempotency-Key? · Body: { provider?, policy?, size?, image?, require?, ttlSeconds?, visibility?, env?, secrets? } · env/secrets: max 64 vars and 64 KiB combined, reserved names rejected, values never persisted (see ADR-0012)",
              },
              {
                method: "GET",
                path: "/v1/sessions",
                scope: "sessions | sessions:demo",
                summary:
                  "List Sessions belonging to the authenticated apiKeyId (supports ?limit=N, default 25, max 100).",
              },
              {
                method: "GET",
                path: "/v1/sessions/:id",
                scope: "sessions | sessions:demo",
                summary:
                  "Get Session detail, active commands, Leases, and ordered logs (?afterSeq=N).",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/preview",
                scope: "sessions | sessions:demo",
                summary:
                  "Return 200 with { url, expiresAt, access, port } for a listening port on a ready Session. Requires the owning API key and matching BYOK headers for BYOK Sessions. Sends Cache-Control: no-store.",
                notes:
                  "Body: { port, access?, ttlSeconds? }. Port must be an integer from 1 to 65535. Auto prefers signed access and uses public access on Luxor, Boxd, Vercel Sandbox, Fly.io Sprites and Archil. Modal serves signed connect tokens on any port and rejects explicit public access with 422 preview_unsupported. Vercel Sandbox registers ports dynamically via sandbox.update({ ports }) for public *.vercel.run links (expiresAt: null) and rejects explicit signed access with 422 preview_unsupported. Fly.io Sprites registers the port as a public service on the running Sprite for public *.sprites.app links (expiresAt: null) and rejects explicit signed access with 422 preview_unsupported. Archil exposes the port on the running sandbox for a public *.archil.app link (expiresAt: null) and rejects explicit signed access with 422 preview_unsupported. Smol Machines returns signed, expiring port links for up to 16 preview ports, and explicit public access on it returns 422 preview_unsupported. boat.dev does not offer Preview URLs, so preview requests on a boat.dev Session return 422 preview_unsupported. Explicit signed access fails with 422 preview_unsupported when unavailable. The limit is 20 preview requests per minute per API key. HTTP 429 rate_limited includes details.retryAfterMs.",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/renew",
                scope: "sessions | sessions:demo",
                summary:
                  "Extend TTL from now up to HARD_SESSION_MAX_TTL_SECONDS (86400s from createdAt).",
                notes: "Body: { ttlSeconds }",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/close",
                scope: "sessions | sessions:demo",
                summary:
                  "Gracefully tear down the sandbox, settle final USD usage, and release the Sandbox Lease.",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/kill",
                scope: "sessions | sessions:demo",
                summary:
                  "Force-kill the sandbox and cancel active leases (guarded against close-during-boot races).",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/exec",
                scope: "sessions | sessions:demo",
                summary:
                  "Run a synchronous foreground command bounded to <= 300s inside the Session. Optional per-command env and secrets apply to this command only.",
                notes:
                  "Body: { command, runtime?, cwd?, timeoutSeconds?, env?, secrets? } · Same env/secrets validation as Session create",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/commands",
                scope: "sessions | sessions:demo",
                summary:
                  "Start a detached Session Command (max 4 concurrent active commands per Session). Optional per-command env and secrets apply to this command only; detached secrets are recovered from the guest at poll time for redaction.",
                notes:
                  "Header: Idempotency-Key? · Body: { command, runtime?, cwd?, env?, secrets? } · Same env/secrets validation as Session create",
              },
              {
                method: "GET",
                path: "/v1/sessions/:id/commands/:commandId",
                scope: "sessions | sessions:demo",
                summary:
                  "Poll detached command status, exit code, and incremental stdout/stderr (?afterSeq=N).",
              },
              {
                method: "POST",
                path: "/v1/sessions/:id/commands/:commandId/kill",
                scope: "sessions | sessions:demo",
                summary:
                  "Terminate a running detached process inside the Session.",
              },
              {
                method: "PUT",
                path: "/v1/sessions/:id/files?path=...",
                scope: "sessions | sessions:demo",
                summary:
                  "Stream raw file bytes (<= 25 MiB) into the Session sandbox via ephemeral File Storage.",
              },
              {
                method: "GET",
                path: "/v1/sessions/:id/files?path=...",
                scope: "sessions | sessions:demo",
                summary:
                  "Download raw file bytes (<= 25 MiB) with Cache-Control: no-store and nosniff headers.",
              },
              {
                method: "PUT",
                path: "/v1/sessions/:id/archive?dir=...",
                scope: "sessions | sessions:demo",
                summary:
                  "Upload and safely unpack a sanitized .tar.gz directory archive (<= 25 MiB compressed).",
              },
              {
                method: "GET",
                path: "/v1/sessions/:id/archive?dir=...",
                scope: "sessions | sessions:demo",
                summary:
                  "Pack a sandbox directory on remote host and stream back the .tar.gz archive (<= 25 MiB).",
              },
            ],
          },
        ],
      },
      {
        id: "agent-readable-docs",
        title: "Agent-readable docs & OpenAPI",
        blocks: [
          {
            kind: "paragraph",
            text: `These guides are also published as plain files so coding agents can read them without a browser. They are generated from the same content as this site by bun run docs:generate.`,
          },
          {
            kind: "table",
            caption: "Agent-readable documentation endpoints on kubik.my.id",
            columns: ["Path", "Content"],
            rows: [
              [
                "/llms.txt",
                "Short index of every guide and the core endpoints",
              ],
              ["/llms-full.txt", "All guides concatenated as Markdown"],
              [
                "/docs/<slug>.md",
                "One guide as Markdown (quickstart, routing, providers, sessions, api, sdk, mcp, security)",
              ],
              [
                "/openapi.json",
                "OpenAPI 3.1 description of all 23 /v1/* routes, including Plan and Session Preview URLs, Bearer auth, the X-Kubik-* BYOK headers and Idempotency-Key",
              ],
            ],
          },
        ],
      },
      {
        id: "error-envelope",
        title: "Uniform error envelope & status codes",
        blocks: [
          {
            kind: "code",
            title: "JSON error payload format",
            code: `{
  "error": {
    "code": "rate_limited",
    "message": "Shared real-session per-minute rate limit reached.",
    "retryable": true,
    "details": {
      "retryAfterMs": 12000
    }
  }
}`,
          },
          {
            kind: "table",
            caption:
              "HTTP status mappings returned by mapConvexErrorToResponse",
            columns: ["Status", "Error code", "Retryable", "Meaning"],
            rows: [
              [
                "400",
                "bad_request",
                "false",
                "Invalid arguments, malformed JSON, unknown size, or path error",
              ],
              [
                "401",
                "unauthorized",
                "false",
                "Missing or invalid Bearer kbk_ API key",
              ],
              [
                "403",
                "forbidden",
                "false",
                "Missing scope, cross-key access, or missing BYOK headers",
              ],
              [
                "404",
                "not_found",
                "false",
                "Unknown endpoint, runId, sessionId, or remote file",
              ],
              [
                "409",
                "conflict",
                "false",
                "Session not ready or hard 24h TTL ceiling exhausted",
              ],
              [
                "409",
                "idempotency_conflict",
                "false",
                "Idempotency key reused with a different size or image",
              ],
              [
                "413",
                "payload_too_large",
                "false",
                "Upload or remote file/archive exceeds 25 MiB",
              ],
              [
                "422",
                "no_provider",
                "false",
                "No configured healthy non-cooldown provider matched",
              ],
              [
                "422",
                "size_unsupported",
                "false",
                "No provider can meet the requested size; details lists { size, providers: [{ id, sizes }] }",
              ],
              [
                "422",
                "image_unsupported",
                "false",
                "No configured provider takes custom images, or the pinned Provider does not; details lists { image, providers } with the oci Providers",
              ],
              [
                "422",
                "capabilities_unsupported",
                "false",
                "No configured provider offers every capability in require, or the pinned Provider does not; details lists { require, providers: [{ id, capabilities }] }",
              ],
              [
                "422",
                "preview_unsupported",
                "false",
                "The Provider cannot expose the requested port or access mode, or its policy refuses exposure",
              ],
              [
                "429",
                "rate_limited / concurrency_limit / budget_exceeded",
                "true / false",
                "Quota, concurrency, or budget limit hit; budget_exceeded also covers a shared-key Session's worst-case cost; inspect retryAfterMs",
              ],
              [
                "422",
                "provider_setup_error",
                "false",
                "Upstream provider rejected setup/auth configuration, or a Custom Image is missing required tools or failed verification",
              ],
              [
                "503",
                "all_providers_failed",
                "true",
                "All candidate providers failed during failover",
              ],
              [
                "504",
                "timeout",
                "true",
                "Upstream Convex action or provider request exceeded deadline (POST /v1/runs returns 202 when the 45s sync wait expires)",
              ],
            ],
          },
          {
            kind: "paragraph",
            text: "/v1 API keys can request every size. 403 size_requires_byok applies only to website requests on kubik.my.id: any xlarge Race, or an xlarge Run or Session without a BYOK key for a Provider that offers xlarge.",
          },
        ],
      },
    ],
  };
}
