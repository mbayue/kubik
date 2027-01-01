import { DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk/routing";
import type { DocPage } from "./types";

export function getRoutingDocPage(): DocPage {
  return {
    slug: "routing",
    chapter: "02",
    kicker: "02 / Routing & failover",
    title: "Routing & failover",
    group: "Getting started",
    summary:
      "How Kubik picks a Provider, fails over on stalls and infrastructure errors, applies Cooldown, and promotes Race winners.",
    sections: [
      {
        id: "routing-policies",
        title: "Routing Policies",
        blocks: [
          {
            kind: "paragraph",
            text: "Unpinned Runs and Sessions try Providers in the order your Routing Policy sets. Route Preview updates live.",
          },
          {
            kind: "paragraph",
            text: "Docker comes last in the default chain and is eligible only after opt-in. At $0 for every size, it ranks first under cheapest when eligible. Under fastest it competes on latency. Hosted Kubik skips Docker.",
          },
          {
            kind: "callout",
            tone: "warning",
            title: "Pin docker for local execution",
            text: "Docker containers share the host kernel and lack VM isolation. If the daemon is unavailable during boot, an unpinned request can fail over to a paid cloud Provider. Pin docker to keep commands, Session env and secrets on your chosen Engine. An invalid image stops failover. Requiring ports excludes Docker even when pinned.",
          },
          {
            kind: "table",
            caption: "Routing Policies evaluated in convex/routing/engine.ts",
            columns: [
              "Routing Policy",
              "Ranking criterion",
              "Tie-breaker & behavior",
            ],
            rows: [
              [
                "fastest",
                "Lowest expected total duration (medianBootMs + medianExecMs)",
                "Tries fastest configured non-cooldown provider that fits the requested Sandbox Size first; falls back across remaining fitting candidates on infra errors.",
              ],
              [
                "cheapest",
                "Lowest estimated hourlyUsd at the requested Sandbox Size for expected duration",
                "10% price tie-breaker (PRICE_TIE_RATIO = 0.1): candidates within 10% of minimum cost sort by lower total latency.",
              ],
              [
                "failover_chain",
                `Explicit ordered chain (default: ${DEFAULT_ROUTING_CHAIN.join(", ")})`,
                "Boots the first candidate that fits the requested Sandbox Size with a quickFallbackMs timer (clamped 1500ms to 30000ms, default 2000ms). Late creates abort and clean up.",
              ],
            ],
          },
        ],
      },
      {
        id: "sandbox-sizes",
        title: "Sandbox Sizes & routing",
        blocks: [
          {
            kind: "paragraph",
            text: "Runs, Races and Sessions can request a minimum Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). Before a Routing Policy ranks candidates, Providers without an entry for the requested size are dropped, including pinned Providers. cheapest compares each candidate's hourly price at that size; fastest and failover_chain order only the Providers that fit. Without a size, each Provider uses its default entry.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Route Preview",
                text: "Accepts the same size and returns the size it would give, the vCPU and memory resources, and the estimated cost at that size.",
              },
              {
                label: "Refusals",
                text: "If no Provider can meet the size, the request fails with 422 size_unsupported and details { size, providers: [{ id, sizes }] }. On kubik.my.id, website visitors without BYOK keys can request up to large. A configured self-hosted Docker Provider can also serve xlarge without BYOK. Reusing an idempotency key with a different size returns 409 idempotency_conflict.",
              },
              {
                label: "Failover",
                text: "A Provider that rejects the size at create time (quota, capacity, size not offered) is classified as infra, so failover moves to the next fitting Provider and never to a smaller size.",
              },
            ],
          },
        ],
      },
      {
        id: "capabilities-and-plan",
        title: "Required capabilities & Plan",
        blocks: [
          {
            kind: "paragraph",
            text: "Runs, Races and Sessions can list capabilities in require: ports, pause, background, gpu, fault-injection or custom-image. Providers that lack any of them are dropped before a Routing Policy ranks candidates, including pinned Providers and every Race lane. custom-image matches Providers with image kind oci. If none qualify, the request fails with 422 capabilities_unsupported and details { require, providers: [{ id, capabilities }] }; an unknown capability returns 400 bad_request.",
          },
          {
            kind: "paragraph",
            text: "A Plan answers whether a request can be placed before you create it. POST /v1/plan, kubik.plan() and the kubik_plan MCP tool take the same inputs as a create (kind, provider, policy, size, require, and image or ttlSeconds for Sessions) and never create anything. The result carries ok, a typed reason that matches the 422 error code a create would return, the placement and ordered fallbacks, the estimated cost, and a walk of every Provider with its verdict and skip reason. Route Preview is unchanged and stays the live forecast for the active Routing Policy.",
          },
          {
            kind: "paragraph",
            text: "A Plan follows the key that asks. A runs-only key cannot plan a Session (403 forbidden). A self-serve sessions:demo key plans a Session only with BYOK headers (X-Kubik-<Provider>-Key, X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret for modal, or X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id for vercel); without them the Plan returns 200 with ok false and reason byok_required, and every Provider outside your BYOK set is skipped as byok_required. A Run Plan with BYOK headers also uses only the Providers they unlock, and without them it plans on shared keys. An operator sessions-scoped key plans against the shared fleet and its daily Session budget. A Plan warns with ok false and reason ttl_unsupported when ttlSeconds is above the maximum, while POST /v1/sessions clamps the TTL to that maximum. A pinned Provider and every Race lane stay eligible during Cooldown, as a create runs them anyway.",
          },
          {
            kind: "code",
            title: "Plan a GPU Session before creating it",
            code: `curl -s https://api.kubik.my.id/v1/plan \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "X-Kubik-Instabox-Key: $INSTABOX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{ "kind": "session", "size": "large", "require": ["gpu"], "ttlSeconds": 3600 }'`,
          },
          {
            kind: "paragraph",
            text: "Self-serve sessions:demo keys need the BYOK header to plan a Session. An operator sessions-scoped key can drop it and plan against shared fleet credits.",
          },
        ],
      },
      {
        id: "failure-taxonomy",
        title: "Error classification & failover boundaries",
        blocks: [
          {
            kind: "paragraph",
            text: "Provider adapters normalize raw SDK errors into three failure classes. Only infra failures trigger automatic multi-provider failover during boot; setup errors (such as auth or invalid spec) fail immediately with provider_setup_error (HTTP 422), and once user code runs inside a sandbox, non-zero exit codes or command timeouts never re-run blindly on another provider.",
          },
          {
            kind: "table",
            caption: "Failure classes across adapters and execution loops",
            columns: [
              "Failure class",
              "Typical cause",
              "Fails over?",
              "Counts toward cooldown?",
            ],
            rows: [
              [
                "command",
                "Non-zero script exit or guest command timeout",
                "No (command executed)",
                "No",
              ],
              [
                "setup",
                "Auth error (401/403), bad spec (400/422 validation), missing key, path error",
                "No (fails immediately with provider_setup_error / 422)",
                "No (bad config does not quarantine shared fleet)",
              ],
              [
                "infra",
                "Boot timeout / stall, 429 rate limit, 5xx upstream outage, quickFallbackMs exceed, Provider rejecting the requested Sandbox Size at create time",
                "Yes (next healthy candidate that fits the requested size)",
                "Yes (only on shared non-BYOK non-fault attempts)",
              ],
            ],
          },
        ],
      },
      {
        id: "quick-fallback-and-cleanup",
        title: "quickFallbackMs & late-creation cleanup",
        blocks: [
          {
            kind: "paragraph",
            text: "When failover_chain races against quickFallbackMs (minimum 1500ms), raceCreateWithDeadline passes an AbortSignal to adapter.create or adapter.createSessionSandbox and tracks the slow promise synchronously. If a slow create settles after fallback triggers, Kubik immediately kills the superseded remote sandbox before returning (and enqueues @convex-dev/action-retrier if immediate teardown throws).",
          },
          {
            kind: "callout",
            tone: "warning",
            title: "Session failover stops after boot",
            text: "Once a stateful Session marks ready, Kubik never fails over mid-session to a second provider because filesystem state on the original sandbox cannot be transparently cloned after commands begin.",
          },
        ],
      },
      {
        id: "cooldowns-and-faults",
        title: "Cooldown isolation & test failover (no sandbox cost)",
        blocks: [
          {
            kind: "bullets",
            items: [
              {
                label: "2-failure 60s quarantine",
                text: "Two consecutive shared-key infra failures place a provider into cooldown for 60s with a scheduled idempotent internalClearCooldown recovery.",
              },
              {
                label: "BYOK & fault isolation",
                text: "recordProviderAttemptOutcome ignores BYOK requests and fault-injected chaos attempts so external callers cannot poison global public routing.",
              },
              {
                label: "Operator-only cooldown reset",
                text: "Manual cooldown clearing is restricted to internalResetProviderCooldown via Convex CLI; public browsers display live remaining cooldown countdowns only.",
              },
              {
                label: "Test failover (no sandbox cost)",
                text: "Per-workspace providerFaults (forceBootError, forceSlowBoot 3500ms) fire before any remote SDK billable call so failover can be rehearsed locally at zero cost.",
              },
            ],
          },
        ],
      },
      {
        id: "race-playground",
        title: "Side-by-side Races",
        blocks: [
          {
            kind: "paragraph",
            text: "The /race workspace and POST /v1/races execute the same runtime and command simultaneously across 2 to 4 selected providers, comparing boot ms vs execution ms stacked bars, live stdout/stderr lanes, Fastest and Cheapest badges, and 1-click workspace policy promotion. Races do not route: every selected Provider must support the requested Sandbox Size or the Race fails with size_unsupported, and each lane shows the size it got.",
          },
          {
            kind: "actions",
            items: [
              {
                label: "Launch Race Playground",
                target: { type: "view", view: "race" },
              },
            ],
          },
        ],
      },
    ],
  };
}
