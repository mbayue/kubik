import type { DocPage } from "./types";

export function getSessionsDocPage(_base: string): DocPage {
  return {
    slug: "sessions",
    chapter: "04",
    kicker: "04 / Sessions",
    title: "Sessions",
    group: "Core platform",
    summary:
      "Persistent sandboxes, 2s to 10s adaptive detached polling, <= 25 MiB Convex File Storage relays, 24h max TTL renewals, and exact lease settlement.",
    sections: [
      {
        id: "session-lifecycle",
        title: "Session lifecycle & boot guards",
        blocks: [
          {
            kind: "paragraph",
            text: "Sessions follow queued -> booting -> ready -> closing -> closed | killed | timed_out | failed (while their underlying Sandbox Lease transitions through active -> released | reaped | killed). During boot, cancelRequestedAt guards prevent close or kill requests issued mid-provision from transitioning a dying session into ready or leaving dangling active leases.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Sandbox Size",
                text: "sessions.create() accepts an optional size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum and is fixed for the Session's whole life. Session responses include the requested size and the resources actually given; if no Provider fits, create fails with 422 size_unsupported.",
              },
              {
                label: "Custom Image",
                text: "sessions.create() accepts an optional image: a public OCI reference pinned to an explicit tag other than latest, or to an @sha256 digest. Remote Custom Images need a sessions-scoped API key or cloud BYOK credentials. Demo Sessions cannot use them. Daytona, Boxd, Modal, Fly.io Sprites, Archil, Smol Machines and opt-in Docker have image kind oci. Docker Sessions run in containers sharing the host kernel without VM isolation. Like size, the image is fixed for the Session's whole life and returned on the Session. If no Provider takes images, create fails with 422 image_unsupported.",
              },
              {
                label: "Create deadline",
                text: "Pulling an image can be slow, so a Custom Image Session gets one shared 5 minute create deadline across candidate Providers and no quick fallback. Only an infra failure fails over to the next oci Provider.",
              },
              {
                label: "Required tools",
                text: "Right after boot, Kubik checks that the image has bash, setsid, tar, base64, stat and dd. If any is missing, the sandbox is torn down and the Session fails as a setup error (422 provider_setup_error) without failing over, because another Provider would boot the same image.",
              },
              {
                label: "Compatible base images",
                text: "Debian and Ubuntu images such as node:22.11.0-bookworm, python:3.12-slim or oven/bun:1.2.21-debian work out of the box. Minimal images such as Alpine, distroless or scratch lack bash, and BusyBox setsid and dd differ from the GNU flags, so they fail the tool check out of the box. To use Alpine, build and push a public image under an explicit tag (not latest) or an @sha256 digest, with RUN apk add --no-cache bash coreutils util-linux tar in its Dockerfile.",
              },
            ],
          },
          {
            kind: "table",
            caption: "Session lifetime limits from convex/guardrails.ts",
            columns: ["Parameter", "Value / range", "Enforcement"],
            rows: [
              [
                "Default TTL (SESSION_DEFAULT_TTL_SECONDS)",
                "3600s (1 hour)",
                "Applied when ttlSeconds is omitted",
              ],
              [
                "Minimum TTL (SESSION_MIN_TTL_SECONDS)",
                "60s",
                "Lower clamp bound",
              ],
              [
                "Configurable Max TTL (SESSION_MAX_TTL_SECONDS)",
                "14400s default (4h)",
                "Environment override capped by hard limit",
              ],
              [
                "Hard TTL Ceiling (HARD_SESSION_MAX_TTL_SECONDS)",
                "86400s (24 hours)",
                "renewTtl rejects remainingSeconds <= 0 with 409 conflict",
              ],
              [
                "Foreground exec cap",
                "300s (MAX_FOREGROUND_EXEC_SECONDS)",
                "Use detached startCommand for longer Session Commands",
              ],
              [
                "Concurrent detached commands",
                "4 active commands per Session",
                "5th concurrent start returns 429 concurrency_limit",
              ],
            ],
          },
        ],
      },
      {
        id: "env-and-secrets",
        title: "Session env & secrets (zero-persistence)",
        blocks: [
          {
            kind: "paragraph",
            text: "sessions.create(), session.exec() and session.startCommand() accept optional env (non-secret variables) and secrets (sensitive credentials) maps, across the HTTP API, SDK (Remote and Standalone), MCP and CLI. Secret values are never persisted: Convex tables store only envNames and secretNames (sorted string arrays) plus an internal envHash used solely for idempotency replay comparison, and responses expose names only. Values live in memory for one action call and inside the guest sandbox under /tmp/.kubik (env.sh with POSIX export entries, secret-names.json, and per-command cmd-<id>.secrets.json for detached commands), all removed when the Session closes.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Validation",
                text: "Names must match /^[A-Za-z_][A-Za-z0-9_]*$/. Reserved shell and loader names (LD_PRELOAD, LD_LIBRARY_PATH, BASH_ENV, ENV, IFS, SHELLOPTS, PROMPT_COMMAND and others, plus any DYLD_* or KUBIK_* prefix) are rejected. Values must be NUL-free strings, env and secrets keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes (64 KiB). Rejections are 400 bad_request and name only the offending variable, never a value.",
              },
              {
                label: "Command wrapping",
                text: "Every command sources /tmp/.kubik/env.sh when readable, then applies per-command exports in the same shell, so $MY_TOKEN references work naturally and positional parameters, cwd and exit codes are preserved. Detached command polls recover secret values from the guest at tick time to keep redacting streamed output, so reconnecting clients stay protected.",
              },
              {
                label: "Idempotency",
                text: "Replaying an Idempotency-Key with a different env or secrets payload returns 409 idempotency_conflict, detected by comparing the stored envHash without ever needing the values.",
              },
              {
                label: "CLI safety",
                text: "kubik session create, exec and start accept repeatable --env KEY=VAL for non-secret variables and --secret-env KEY, which reads the value from the process environment. Secret values must never appear in argv or shell history; --secret-env KEY=VAL is rejected with a hint.",
              },
            ],
          },
        ],
      },
      {
        id: "preview-urls",
        title: "Preview URLs for listening ports",
        blocks: [
          {
            kind: "paragraph",
            text: "Require ports when creating a Session for a Preview URL. This excludes Docker, which publishes no host ports. Start a server inside a ready Session and request its listening port with session.getPreviewUrl(port), POST /v1/sessions/:id/preview, or kubik_get_session_preview. In Mission Control, the Session owner can get, open and copy the link. For BYOK Sessions, load the matching Provider credentials. The console clears the link when you switch Sessions or the Session leaves ready.",
          },
          {
            kind: "paragraph",
            text: "Auto returns signed access on Daytona, Blaxel, InstaBox, Modal and Smol Machines, and public access on Luxor, Boxd, Vercel Sandbox, Fly.io Sprites and Archil. Anyone with a signed link can use it while valid. Public links require no token. Explicit signed access fails with 422 preview_unsupported on public-only Providers. Explicit public access on Daytona makes the whole sandbox public. Smol Machines returns signed, expiring port links for up to 16 preview ports, and explicit public access on it returns 422 preview_unsupported. boat.dev does not offer Preview URLs, so preview requests on a boat.dev Session return 422 preview_unsupported.",
          },
          {
            kind: "paragraph",
            text: "For links with native expiry, ttlSeconds defaults to 900, is clamped to 60 to 3600, and is capped by the time left on the Session, even when fewer than 60 seconds remain. Smol Machines returns 409 session_expired when less than 60 seconds remain. expiresAt is epoch milliseconds or null for a Session-lifetime link. Closing or killing the Session removes its previews. HTTP 200 preview responses send Cache-Control: no-store. InstaBox signed requests rotate the port token with rotateToken: true, invalidating earlier signed links for that port. The 303 redirect requires clients to retain the cookie. Boxd proxy DNS can take about 18 seconds to resolve.",
          },
        ],
      },
      {
        id: "detached-polling",
        title: "Adaptive detached command polling",
        blocks: [
          {
            kind: "paragraph",
            text: "Convex Node actions have a 25-minute runtime ceiling and burn action compute per second, so 1h+ dev servers, test suites, or model builds should not block in one action. Instead, POST /v1/sessions/:id/commands launches the process detached inside the provider sandbox and schedules short adaptive poll ticks (2s while output flows, stepping back to 5s and 10s while idle) that stream incremental stdout/stderr into sessionLogs and pack oversized output chunks safely.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "UTF-8 split safety",
                text: "Multi-byte characters split across poll boundaries are buffered cleanly in convex/providers/utf8.ts so logs never emit corrupted replacement glyphs.",
              },
              {
                label: "Incremental cursors",
                text: "GET /v1/sessions/:id and GET /v1/sessions/:id/commands/:commandId accept ?afterSeq=N and return nextAfterSeq for O(new lines) tailing.",
              },
            ],
          },
        ],
      },
      {
        id: "file-and-archive-relay",
        title: "File & archive relay (<= 25 MiB)",
        blocks: [
          {
            kind: "paragraph",
            text: "To bypass Convex's 5 MiB Node action argument limit without buffering unbounded HTTP bodies, file and .tar.gz archive transfers stream through ephemeral Convex File Storage (ctx.storage) with a strict 25 MiB limit (MAX_SESSION_TRANSFER_BYTES = 26,214,400 bytes).",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Streaming upload guard",
                text: "readBoundedRequestBlob cancels the ReadableStream as soon as cumulative bytes cross 25 MiB, returning 413 payload_too_large.",
              },
              {
                label: "Pre-download size check",
                text: "Adapters run remote wc -c checks (assertRemoteByteCountWithinLimit) prior to downloading archives or files.",
              },
              {
                label: "Tar sanitization & MIME safety",
                text: "extractTarGz rejects symlinks, hardlinks, PAX headers, absolute paths, and '..' traversal. Stored relay blobs explicitly specify application/gzip or application/octet-stream so Convex's Node storage client sends valid Content-Type headers.",
              },
              {
                label: "Zero-leak blob cleanup",
                text: "Staged blobs are deleted in HTTP finally blocks and tracked in stagedRelayBlobs with a 10-minute cleanup cron in convex/crons.ts (internalSweepExpiredRelayBlobs).",
              },
            ],
          },
        ],
      },
      {
        id: "ttl-renewal-and-settlement",
        title: "Live TTL renewal & post-delete settlement",
        blocks: [
          {
            kind: "paragraph",
            text: "POST /v1/sessions/:id/renew updates both remote provider TTLs (where supported, such as Daytona setTtl and Blaxel metadata renewal; Providers with a creation-time hard TTL such as Modal and Smol Machines return providerRenewed: false) and Convex lease expirations guarded by expectedExpiresAt so stale reapers never kill a renewed session. When a session closes, expires, or is killed, Convex queries provider usage summaries where available or settles elapsed wall-clock cost into sessionBudgetLedger.",
          },
        ],
      },
    ],
  };
}
