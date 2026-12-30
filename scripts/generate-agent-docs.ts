import {
  getProviderByokHeaderNames,
  getProviderByokSpec,
} from "../packages/sdk/src/byok.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROVIDER_CATALOG } from "../packages/sdk/src/providers/catalog.js";
import { VALID_CAPABILITIES } from "../packages/sdk/src/routing/engine.js";
import { SANDBOX_SIZES } from "../packages/sdk/src/types.js";
import { getDocsPages } from "../src/lib/docsContent";
import type { DocBlock, DocPage } from "../src/lib/docs/types";

/** Public website origin that serves the generated files. */
export const SITE_ORIGIN = "https://kubik.my.id";
/** Public HTTP API origin documented by the generated files. */
export const API_ORIGIN = "https://api.kubik.my.id";

export interface GeneratedFile {
  /** Path relative to the repository root. */
  path: string;
  content: string;
}

type Json = Record<string, unknown>;

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function renderTable(columns: string[], rows: string[][]): string {
  const header = `| ${columns.map(escapeCell).join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map(escapeCell).join(" | ")} |`);
  return [header, divider, ...body].join("\n");
}

function renderFence(code: string): string {
  const longestRun = Math.max(
    0,
    ...(code.match(/`+/g) ?? []).map((run) => run.length),
  );
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${code}\n${fence}`;
}

function renderBlock(block: DocBlock): string | null {
  switch (block.kind) {
    case "paragraph":
      return block.text;
    case "bullets":
      return block.items
        .map((item) =>
          item.label ? `- **${item.label}:** ${item.text}` : `- ${item.text}`,
        )
        .join("\n");
    case "callout":
      return `> **${block.tone === "warning" ? "Warning" : "Note"}: ${block.title}**\n> ${block.text}`;
    case "code": {
      if (block.tabs) {
        return [
          `**${block.title}**`,
          ...block.tabs.map(
            (tab) => `*${tab.label}*\n\n${renderFence(tab.code)}`,
          ),
        ].join("\n\n");
      }
      return `**${block.title}**\n\n${renderFence(block.code)}`;
    }
    case "table":
      return `**${block.caption}**\n\n${renderTable(block.columns, block.rows)}`;
    case "endpoints":
      return renderTable(
        ["Method", "Path", "Scope", "Summary", "Notes"],
        block.items.map((item) => [
          item.method,
          `\`${item.path}\``,
          item.scope,
          item.summary,
          item.notes ?? "",
        ]),
      );
    case "actions": {
      const links = block.items.flatMap((item) =>
        item.target.type === "doc"
          ? [`[${item.label}](${SITE_ORIGIN}/docs/${item.target.slug}.md)`]
          : [],
      );
      return links.length > 0 ? `Related: ${links.join(" | ")}` : null;
    }
  }
}

/** Renders one documentation guide as Markdown. */
export function renderDocPageMarkdown(page: DocPage): string {
  const parts = [
    `# ${page.title}`,
    page.summary,
    `Guide ${page.chapter} (${page.group}). Canonical page: ${SITE_ORIGIN}/docs/${page.slug}`,
  ];
  for (const section of page.sections) {
    parts.push(`## ${section.title}`);
    for (const block of section.blocks) {
      const rendered = renderBlock(block);
      if (rendered !== null) parts.push(rendered);
    }
  }
  return `${parts.join("\n\n")}\n`;
}

function renderLlmsTxt(pages: DocPage[]): string {
  const lines = [
    "# Kubik",
    "",
    "> Hosted Kubik routes commands to Daytona, Blaxel, InstaBox, Boxd, Luxor, Modal, Vercel Sandbox, Fly.io Sprites, Archil, boat.dev and Smol Machines. boat.dev uses a shared BOAT_API_KEY on Convex or the caller's X-Kubik-Boat-Key for BYOK. It offers no Preview URLs, Custom Images or the xlarge Sandbox Size. Smol Machines runs on shared keys or a caller's X-Kubik-Smolmachines-Key, and its Preview URLs are signed only. Standalone and self-hosted users can opt in to Docker for trusted workloads. Local containers share the host kernel and lack VM isolation.",
    "",
    "Use Plan (`POST /v1/plan`, `kubik.plan()`, `kubik_plan`) to check whether a Run, Race or Session can be placed before creating it, and `require` to route only to Providers with the capabilities you need.",
    "",
    "## Guides",
    "",
    ...pages.map(
      (page) =>
        `- [${page.title}](${SITE_ORIGIN}/docs/${page.slug}.md): ${page.summary}`,
    ),
    "",
    "## API",
    "",
    `- [OpenAPI 3.1 description](${SITE_ORIGIN}/openapi.json): every /v1/* route, request and response shapes, Bearer auth, BYOK headers and Idempotency-Key`,
    `- \`GET ${API_ORIGIN}/v1/providers\`: Providers, prices, size tables, capabilities and health`,
    `- \`POST ${API_ORIGIN}/v1/route-preview\`: live forecast for the active Routing Policy`,
    `- \`POST ${API_ORIGIN}/v1/plan\`: can this Run, Race or Session be placed, and why or why not`,
    `- \`POST ${API_ORIGIN}/v1/runs\`: submit an ephemeral Run`,
    `- \`POST ${API_ORIGIN}/v1/races\`: race 2 to 4 Providers side by side`,
    `- \`POST ${API_ORIGIN}/v1/sessions\`: create a stateful Session`,
    `- \`POST ${API_ORIGIN}/v1/sessions/:id/preview\`: get a Preview URL for a listening port (SDK: \`session.getPreviewUrl()\`, MCP: \`kubik_get_session_preview\`)`,
    "",
    "## Optional",
    "",
    `- [Full documentation](${SITE_ORIGIN}/llms-full.txt): every guide concatenated as Markdown`,
    "",
  ];
  return lines.join("\n");
}

function renderLlmsFullTxt(pages: DocPage[]): string {
  const intro = [
    "# Kubik documentation (full)",
    "",
    `Every Kubik guide in one file. Index: ${SITE_ORIGIN}/llms.txt. OpenAPI: ${SITE_ORIGIN}/openapi.json.`,
    "",
  ].join("\n");
  const body = pages
    .map((page) => renderDocPageMarkdown(page).trimEnd())
    .join("\n\n---\n\n");
  return `${intro}\n${body}\n`;
}

export { getProviderByokHeaderNames as providerByokHeaderNames };

/**
 * The BYOK request headers a caller may send for Runs and Sessions: each Provider's
 * primary key (the whole set where partial sets are rejected), then the rest.
 */
export function byokHeaderNames(): string[] {
  const names = CLOUD_PROVIDERS.map((provider) => ({
    all: getProviderByokHeaderNames(provider.id),
    together: getProviderByokSpec(provider.id)?.rejectPartial === true,
  }));
  return [
    ...new Set([
      ...names.flatMap(({ all, together }) =>
        together ? all : all.slice(0, 1),
      ),
      ...names.flatMap(({ all }) => all),
    ]),
  ];
}

// Public API reference targets the hosted fleet. Local daemons never accept BYOK.
const CLOUD_PROVIDERS = PROVIDER_CATALOG.filter(
  (provider) => provider.kind === "real",
);
const PROVIDER_IDS = CLOUD_PROVIDERS.map((provider) => provider.id);

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const responseRef = (name: string): Json => ({
  $ref: `#/components/responses/${name}`,
});
const jsonContent = (schema: Json): Json => ({
  "application/json": { schema },
});
const idParam = (name: string, description: string): Json => ({
  name,
  in: "path",
  required: true,
  description,
  schema: { type: "string" },
});

function buildSchemas(): Json {
  const looseObject = (description: string, properties: Json = {}): Json => ({
    type: "object",
    description,
    properties,
    additionalProperties: true,
  });
  const nullableProvider = {
    oneOf: [ref("ProviderId"), { type: "null" }],
  };

  return {
    ProviderId: {
      type: "string",
      enum: PROVIDER_IDS,
      description:
        "Hosted kubik.my.id supports the cloud IDs listed here. Self-hosted deployments can also enable docker for $0 containers that share the host kernel without VM isolation. Docker has no BYOK header.",
    },
    SandboxSize: {
      type: "string",
      enum: [...SANDBOX_SIZES],
      description:
        "Minimum Sandbox Size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16).",
    },
    Capability: {
      type: "string",
      enum: [...VALID_CAPABILITIES],
      description:
        "A feature every routed Provider must offer. custom-image matches Providers with image kind oci.",
    },
    RoutingPolicy: {
      type: "string",
      enum: ["fastest", "cheapest", "failover_chain"],
    },
    Runtime: { type: "string", enum: ["bash", "python", "node"] },
    Visibility: { type: "string", enum: ["private", "public"] },
    PreviewAccess: { type: "string", enum: ["public", "signed"] },
    PreviewAccessRequest: {
      type: "string",
      enum: ["auto", "public", "signed"],
    },
    Require: {
      type: "array",
      items: ref("Capability"),
      description:
        "Capabilities every routed Provider must offer. Unknown values return 400 bad_request; no qualifying Provider returns 422 capabilities_unsupported.",
    },
    EnvVars: {
      type: "object",
      additionalProperties: { type: "string" },
      description:
        "Environment variable map. Names must match /^[A-Za-z_][A-Za-z0-9_]*$/; reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others) are rejected; values must be NUL-free strings. Combined env + secrets payload is capped at 64 variables and 65,536 UTF-8 bytes; violations return 400 bad_request naming only the variable, never a value.",
    },
    EnvNames: {
      type: "array",
      items: { type: "string" },
      description:
        "Sorted names of the non-secret environment variables set on this resource. Values are never persisted or returned.",
    },
    SecretNames: {
      type: "array",
      items: { type: "string" },
      description:
        "Sorted names of the secret environment variables set on this resource. Values are never persisted or returned.",
    },
    Error: {
      type: "object",
      required: ["error"],
      properties: {
        error: {
          type: "object",
          required: ["code", "message", "retryable"],
          properties: {
            code: { type: "string", example: "bad_request" },
            message: { type: "string" },
            retryable: { type: "boolean" },
            details: {
              type: "object",
              additionalProperties: true,
              description:
                "Structured facts for the code, for example { size, providers } for size_unsupported or { require, providers } for capabilities_unsupported.",
            },
          },
        },
      },
    },
    SizeUnsupportedDetails: {
      type: "object",
      required: ["size", "providers"],
      properties: {
        size: ref("SandboxSize"),
        providers: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "sizes"],
            properties: {
              id: ref("ProviderId"),
              sizes: { type: "array", items: ref("SandboxSize") },
            },
          },
        },
      },
    },
    ImageUnsupportedDetails: {
      type: "object",
      required: ["image", "providers"],
      properties: {
        image: { type: "string" },
        providers: { type: "array", items: ref("ProviderId") },
      },
    },
    CapabilitiesUnsupportedDetails: {
      type: "object",
      required: ["require", "providers"],
      properties: {
        require: { type: "array", items: ref("Capability") },
        providers: {
          type: "array",
          items: {
            type: "object",
            required: ["id", "capabilities"],
            properties: {
              id: ref("ProviderId"),
              capabilities: { type: "array", items: ref("Capability") },
            },
          },
        },
      },
    },
    Resources: {
      type: "object",
      required: ["vcpu", "memoryGb"],
      properties: { vcpu: { type: "number" }, memoryGb: { type: "number" } },
    },
    RouteCandidate: {
      type: "object",
      required: [
        "providerId",
        "providerName",
        "estimatedCostUsd",
        "expectedBootMs",
        "expectedTotalMs",
      ],
      properties: {
        providerId: ref("ProviderId"),
        providerName: { type: "string" },
        estimatedCostUsd: { type: "number" },
        expectedBootMs: { type: "number" },
        expectedTotalMs: { type: "number" },
        resources: ref("Resources"),
      },
    },
    RoutePreviewRequest: {
      type: "object",
      properties: {
        provider: nullableProvider,
        policy: ref("RoutingPolicy"),
        size: ref("SandboxSize"),
        expectedSeconds: { type: "number" },
      },
    },
    RoutePreview: {
      type: "object",
      required: [
        "providerId",
        "providerName",
        "strategy",
        "estimatedCostUsd",
        "expectedBootMs",
        "expectedTotalMs",
        "quickFallbackMs",
        "candidates",
        "reason",
      ],
      properties: {
        providerId: { oneOf: [ref("ProviderId"), { type: "null" }] },
        providerName: { type: ["string", "null"] },
        strategy: {
          oneOf: [ref("RoutingPolicy"), { type: "string", enum: ["pinned"] }],
        },
        size: ref("SandboxSize"),
        resources: { oneOf: [ref("Resources"), { type: "null" }] },
        estimatedCostUsd: { type: "number" },
        expectedBootMs: { type: "number" },
        expectedTotalMs: { type: "number" },
        quickFallbackMs: { type: ["number", "null"] },
        candidates: { type: "array", items: ref("RouteCandidate") },
        reason: { type: "string" },
      },
    },
    PlanRequest: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["run", "race", "session"],
          default: "run",
        },
        provider: nullableProvider,
        providers: {
          type: "array",
          items: ref("ProviderId"),
          minItems: 2,
          maxItems: 4,
          description: "Race lanes. Required when kind is race.",
        },
        policy: ref("RoutingPolicy"),
        size: ref("SandboxSize"),
        require: ref("Require"),
        image: {
          type: "string",
          description:
            "Custom Image. Only for kind session: a pinned public OCI reference (explicit non-latest tag or @sha256 digest).",
        },
        ttlSeconds: {
          type: "number",
          exclusiveMinimum: 0,
          description: "Requested Session TTL. Only for kind session.",
        },
        expectedSeconds: { type: "number" },
      },
    },
    PlanWalkEntry: {
      type: "object",
      required: ["providerId", "providerName", "verdict"],
      properties: {
        providerId: ref("ProviderId"),
        providerName: { type: "string" },
        verdict: { type: "string", enum: ["eligible", "skipped"] },
        reason: {
          type: "string",
          enum: [
            "unconfigured",
            "sessions_unsupported",
            "budget_exceeded",
            "not_pinned",
            "not_in_race",
            "byok_required",
            "size_unsupported",
            "image_unsupported",
            "capabilities_unsupported",
            "cooldown",
            "not_in_chain",
          ],
        },
        details: { type: "object", additionalProperties: true },
      },
    },
    Plan: {
      type: "object",
      required: [
        "ok",
        "reason",
        "message",
        "kind",
        "strategy",
        "placement",
        "fallbacks",
        "estimatedCostUsd",
        "quickFallbackMs",
        "walk",
      ],
      properties: {
        ok: { type: "boolean" },
        reason: {
          type: "string",
          enum: [
            "ok",
            "no_provider",
            "budget_exceeded",
            "size_unsupported",
            "image_unsupported",
            "capabilities_unsupported",
            "ttl_unsupported",
            "byok_required",
            "all_in_cooldown",
          ],
          description:
            "ok, or the same code the matching create would return as a 422. ttl_unsupported, all_in_cooldown and byok_required are plan-only: a create clamps the TTL, ignores Cooldown for a pinned Provider and answers 403 forbidden without BYOK.",
        },
        message: { type: "string" },
        kind: { type: "string", enum: ["run", "race", "session"] },
        strategy: {
          oneOf: [
            ref("RoutingPolicy"),
            { type: "string", enum: ["pinned", "race"] },
          ],
        },
        placement: { oneOf: [ref("RouteCandidate"), { type: "null" }] },
        fallbacks: { type: "array", items: ref("RouteCandidate") },
        estimatedCostUsd: { type: "number" },
        quickFallbackMs: { type: ["number", "null"] },
        walk: { type: "array", items: ref("PlanWalkEntry") },
        details: {
          type: "object",
          additionalProperties: true,
          description:
            "Structured facts for a failed plan, matching the 422 error details.",
        },
      },
    },
    ProviderInfo: looseObject(
      "A Provider with status, default and per-size pricing, size table, image kind, capabilities, median latencies and Cooldown state.",
      {
        providerId: ref("ProviderId"),
        name: { type: "string" },
        kind: { type: "string", const: "real" },
        status: {
          type: "string",
          enum: ["healthy", "degraded", "cooldown", "unconfigured"],
        },
        capabilities: { type: "array", items: ref("Capability") },
      },
    ),
    RunRequest: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1 },
        runtime: ref("Runtime"),
        provider: nullableProvider,
        policy: ref("RoutingPolicy"),
        size: ref("SandboxSize"),
        require: ref("Require"),
        timeoutSeconds: { type: "number" },
        visibility: ref("Visibility"),
        wait: {
          type: "boolean",
          default: true,
          description:
            "When true, polls up to 45s and returns 200 if the Run finished, otherwise 202 with { runId, status }. Must be true with BYOK headers.",
        },
      },
    },
    RunSubmitted: {
      type: "object",
      required: ["runId", "status"],
      properties: {
        runId: { type: "string" },
        status: { type: "string" },
        deduplicated: { type: "boolean" },
      },
    },
    RunDetail: looseObject(
      "Run record with Attempts, Sandbox Leases and ordered logs.",
      {
        run: { type: "object", additionalProperties: true },
        attempts: { type: "array", items: { type: "object" } },
        logs: { type: "array", items: { type: "object" } },
        leases: { type: "array", items: { type: "object" } },
        nextAfterSeq: { type: "number" },
      },
    ),
    KillResult: looseObject("Result of a kill or close request.", {
      status: { type: "string" },
      alreadyTerminal: { type: "boolean" },
    }),
    RaceRequest: {
      type: "object",
      required: ["command", "providers"],
      properties: {
        command: { type: "string", minLength: 1 },
        runtime: ref("Runtime"),
        providers: {
          type: "array",
          items: ref("ProviderId"),
          minItems: 2,
          maxItems: 4,
        },
        size: ref("SandboxSize"),
        require: ref("Require"),
        presetId: { type: "string" },
        timeoutSeconds: { type: "number" },
        visibility: ref("Visibility"),
      },
    },
    RaceCreated: {
      type: "object",
      required: ["raceId", "runIds"],
      properties: {
        raceId: { type: "string" },
        runIds: { type: "array", items: { type: "string" } },
        deduplicated: { type: "boolean" },
      },
    },
    RaceDetail: looseObject(
      "Race record with per-Provider lanes and the fastest and cheapest winners.",
    ),
    SessionRequest: {
      type: "object",
      properties: {
        provider: nullableProvider,
        policy: ref("RoutingPolicy"),
        size: ref("SandboxSize"),
        image: {
          type: "string",
          maxLength: 512,
          description:
            "Custom Image: a pinned public OCI reference. Needs a sessions-scoped key or BYOK headers; only oci Providers can serve it.",
        },
        require: ref("Require"),
        ttlSeconds: { type: "number", exclusiveMinimum: 0 },
        visibility: ref("Visibility"),
        env: ref("EnvVars"),
        secrets: ref("EnvVars"),
      },
    },
    SessionInfo: looseObject(
      "A stateful Session. Exposes envNames and secretNames (sorted variable name arrays) but never secret values; an internal envHash used for idempotency replay comparison is stripped from all public responses.",
      {
        _id: { type: "string" },
        status: { type: "string" },
        providerId: ref("ProviderId"),
        size: ref("SandboxSize"),
        image: { type: "string" },
        ttlSeconds: { type: "number" },
        envNames: ref("EnvNames"),
        secretNames: ref("SecretNames"),
      },
    ),
    SessionCommandInfo: looseObject(
      "A Session Command. Exposes envNames and secretNames (sorted variable name arrays) but never secret values.",
      {
        _id: { type: "string" },
        sessionId: { type: "string" },
        commandNumber: { type: "number" },
        status: { type: "string" },
        exitCode: { oneOf: [{ type: "number" }, { type: "null" }] },
        envNames: ref("EnvNames"),
        secretNames: ref("SecretNames"),
      },
    ),
    SessionDetail: looseObject(
      "Session record with Session Commands, Sandbox Leases and ordered logs.",
      {
        session: ref("SessionInfo"),
        commands: { type: "array", items: ref("SessionCommandInfo") },
        logs: { type: "array", items: { type: "object" } },
        leases: { type: "array", items: { type: "object" } },
        nextAfterSeq: { type: "number" },
      },
    ),
    SessionList: looseObject("The caller's Sessions.", {
      sessions: { type: "array", items: ref("SessionInfo") },
    }),
    RenewRequest: {
      type: "object",
      required: ["ttlSeconds"],
      properties: { ttlSeconds: { type: "number", exclusiveMinimum: 0 } },
    },
    PreviewRequest: {
      type: "object",
      required: ["port"],
      properties: {
        port: { type: "integer", minimum: 1, maximum: 65535 },
        access: ref("PreviewAccessRequest"),
        ttlSeconds: {
          type: "number",
          exclusiveMinimum: 0,
          description:
            "For links with native expiry, defaults to 900 seconds and is clamped to 60 to 3600 seconds, then capped by the remaining Session lifetime.",
        },
      },
    },
    PreviewUrl: {
      type: "object",
      required: ["url", "expiresAt", "access", "port"],
      properties: {
        url: { type: "string", format: "uri" },
        expiresAt: {
          description:
            "Expiry in epoch milliseconds, or null for a Session-lifetime link.",
          oneOf: [{ type: "number" }, { type: "null" }],
        },
        access: ref("PreviewAccess"),
        port: { type: "integer", minimum: 1, maximum: 65535 },
      },
    },
    RenewResult: looseObject("The renewed TTL and deadline."),
    ExecRequest: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1 },
        runtime: ref("Runtime"),
        cwd: { type: "string" },
        timeoutSeconds: {
          type: "number",
          description: "Foreground limit, at most 300 seconds.",
        },
        env: ref("EnvVars"),
        secrets: ref("EnvVars"),
      },
    },
    ExecResult: looseObject(
      "Foreground command result with stdout and stderr.",
    ),
    CommandRequest: {
      type: "object",
      required: ["command"],
      properties: {
        command: { type: "string", minLength: 1 },
        runtime: ref("Runtime"),
        cwd: { type: "string" },
        env: ref("EnvVars"),
        secrets: ref("EnvVars"),
      },
    },
    SessionCommandStarted: {
      type: "object",
      required: ["commandId", "commandNumber", "status", "deduplicated"],
      properties: {
        commandId: { type: "string" },
        commandNumber: { type: "number" },
        status: { type: "string" },
        deduplicated: { type: "boolean" },
      },
    },
    CommandDetail: looseObject(
      "Detached Session Command with status, exit code and incremental output.",
      {
        command: ref("SessionCommandInfo"),
        logs: { type: "array", items: { type: "object" } },
        nextAfterSeq: { type: "number" },
      },
    ),
  };
}

type Method = "get" | "post" | "put";

interface OperationSpec {
  method: Method;
  path: string;
  operationId: string;
  summary: string;
  description?: string;
  tag: string;
  /** Sends the stateless BYOK headers. */
  byok?: "runs" | "sessions" | "plan";
  idempotency?: boolean;
  pathParams?: Json[];
  queryParams?: Json[];
  requestBody?: { schema: Json; required?: boolean; contentType?: string };
  responses: Record<string, Json>;
  errors: string[];
}

const ERROR_RESPONSES: Record<string, { status: string; description: string }> =
  {
    BadRequest: { status: "400", description: "Invalid input (bad_request)." },
    Unauthorized: {
      status: "401",
      description: "Missing or invalid Bearer key (unauthorized).",
    },
    Forbidden: {
      status: "403",
      description:
        "Missing scope, cross-key access, missing BYOK headers or size_requires_byok (forbidden).",
    },
    NotFound: { status: "404", description: "Not found (not_found)." },
    Conflict: {
      status: "409",
      description: "conflict or idempotency_conflict.",
    },
    PayloadTooLarge: {
      status: "413",
      description: "Upload exceeds 25 MiB (payload_too_large).",
    },
    Unprocessable: {
      status: "422",
      description:
        "no_provider, size_unsupported, image_unsupported, capabilities_unsupported or provider_setup_error.",
    },
    PreviewUnprocessable: {
      status: "422",
      description:
        "preview_unsupported if the Provider cannot expose the requested port or access mode, or provider_setup_error if Provider setup fails.",
    },
    InternalError: {
      status: "500",
      description: "Unexpected failure (internal_error).",
    },
    RateLimited: {
      status: "429",
      description:
        "rate_limited, concurrency_limit or budget_exceeded; inspect details.retryAfterMs.",
    },
    Unavailable: {
      status: "503",
      description: "all_providers_failed after failover.",
    },
    Timeout: { status: "504", description: "timeout." },
  };

function buildOperations(): OperationSpec[] {
  const sessionId = idParam("id", "Session ID.");
  const commonErrors = ["Unauthorized"];
  const operations: OperationSpec[] = [
    {
      method: "get",
      path: "/v1/providers",
      operationId: "listProviders",
      summary: "List Providers",
      description:
        "Visible Providers with health, default and per-size pricing, size tables, image kind, capabilities and Cooldown state. Unconfigured local Providers are omitted.",
      tag: "Routing",
      responses: {
        "200": {
          description: "Providers.",
          content: jsonContent({
            type: "object",
            required: ["providers"],
            properties: {
              providers: { type: "array", items: ref("ProviderInfo") },
            },
          }),
        },
      },
      errors: ["Unauthorized"],
    },
    {
      method: "post",
      path: "/v1/route-preview",
      operationId: "routePreview",
      summary: "Route Preview",
      description:
        "Live forecast of the Provider the active Routing Policy would pick. Does not read require; use /v1/plan for that.",
      tag: "Routing",
      requestBody: { schema: ref("RoutePreviewRequest") },
      responses: {
        "200": {
          description: "Route Preview.",
          content: jsonContent(ref("RoutePreview")),
        },
      },
      errors: ["BadRequest", "Unauthorized"],
    },
    {
      method: "post",
      path: "/v1/plan",
      operationId: "plan",
      summary: "Plan a Run, Race or Session",
      description:
        "Answers whether a Run, Race or Session can be placed, without creating anything. Returns 200 with ok true or false; only malformed input returns 400. BYOK headers limit a Run or Session Plan to the Providers they unlock; Races ignore them.",
      tag: "Routing",
      byok: "plan",
      requestBody: { schema: ref("PlanRequest") },
      responses: {
        "200": {
          description: "Plan, including when ok is false.",
          content: jsonContent(ref("Plan")),
        },
      },
      errors: ["BadRequest", "Unauthorized"],
    },
    {
      method: "post",
      path: "/v1/runs",
      operationId: "createRun",
      summary: "Submit a Run",
      description:
        "Requires the runs scope. With complete BYOK headers the Run uses only the Providers they unlock, bypasses shared limits and executes within this request, so wait: false returns 400 bad_request. A retry with the same Idempotency-Key returns the original Run without executing it again.",
      tag: "Runs",
      byok: "runs",
      idempotency: true,
      requestBody: { schema: ref("RunRequest"), required: true },
      responses: {
        "200": {
          description:
            "Run finished within the 45s synchronous wait, or a BYOK Run.",
          content: jsonContent(ref("RunDetail")),
        },
        "202": {
          description: "Run accepted and still running.",
          content: jsonContent(ref("RunSubmitted")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "Conflict",
        "Unprocessable",
        "RateLimited",
        "Unavailable",
        "Timeout",
      ],
    },
    {
      method: "get",
      path: "/v1/runs/{id}",
      operationId: "getRun",
      summary: "Get a Run",
      tag: "Runs",
      pathParams: [idParam("id", "Run ID.")],
      queryParams: [
        {
          name: "afterSeq",
          in: "query",
          required: false,
          description: "Return only log entries after this sequence number.",
          schema: { type: "integer", minimum: 0 },
        },
      ],
      responses: {
        "200": { description: "Run.", content: jsonContent(ref("RunDetail")) },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden", "NotFound"],
    },
    {
      method: "post",
      path: "/v1/runs/{id}/kill",
      operationId: "killRun",
      summary: "Kill a Run",
      tag: "Runs",
      pathParams: [idParam("id", "Run ID.")],
      responses: {
        "200": {
          description: "Kill result (idempotent).",
          content: jsonContent(ref("KillResult")),
        },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden", "NotFound"],
    },
    {
      method: "post",
      path: "/v1/races",
      operationId: "createRace",
      summary: "Launch a Race",
      description:
        "Requires the runs scope. Every lane must meet size and require.",
      tag: "Races",
      idempotency: true,
      requestBody: { schema: ref("RaceRequest"), required: true },
      responses: {
        "202": {
          description: "Race accepted.",
          content: jsonContent(ref("RaceCreated")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "Conflict",
        "Unprocessable",
        "RateLimited",
      ],
    },
    {
      method: "get",
      path: "/v1/races/{id}",
      operationId: "getRace",
      summary: "Get a Race",
      tag: "Races",
      pathParams: [idParam("id", "Race ID.")],
      responses: {
        "200": {
          description: "Race.",
          content: jsonContent(ref("RaceDetail")),
        },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden", "NotFound"],
    },
    {
      method: "post",
      path: "/v1/sessions",
      operationId: "createSession",
      summary: "Create a Session",
      description:
        "Needs a sessions-scoped key, or a sessions:demo key with BYOK headers.",
      tag: "Sessions",
      byok: "sessions",
      idempotency: true,
      requestBody: { schema: ref("SessionRequest") },
      responses: {
        "200": {
          description:
            "Existing Session returned for a repeated Idempotency-Key.",
          content: jsonContent(ref("SessionDetail")),
        },
        "201": {
          description: "Session created and ready.",
          content: jsonContent(ref("SessionDetail")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "Conflict",
        "Unprocessable",
        "RateLimited",
        "Unavailable",
        "Timeout",
      ],
    },
    {
      method: "get",
      path: "/v1/sessions",
      operationId: "listSessions",
      summary: "List Sessions",
      tag: "Sessions",
      queryParams: [
        {
          name: "limit",
          in: "query",
          required: false,
          description: "Page size (default 25, max 100).",
          schema: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        },
      ],
      responses: {
        "200": {
          description: "Sessions owned by the key.",
          content: jsonContent(ref("SessionList")),
        },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden"],
    },
    {
      method: "get",
      path: "/v1/sessions/{id}",
      operationId: "getSession",
      summary: "Get a Session",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      queryParams: [
        {
          name: "afterSeq",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 0 },
        },
      ],
      responses: {
        "200": {
          description: "Session.",
          content: jsonContent(ref("SessionDetail")),
        },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden", "NotFound"],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/preview",
      operationId: "getSessionPreviewUrl",
      summary: "Get a Session Preview URL",
      description:
        "Get an ephemeral HTTPS URL for a listening port on a ready Session. Auto prefers signed access where supported and uses public access otherwise. Explicit signed access fails if unsupported. Explicit public access on Daytona makes the entire sandbox public. Modal serves signed connect-token URLs for any port from 1 to 65535; explicit public access on Modal returns 422 preview_unsupported, and its links have no native expiry (expiresAt is null, valid for the Session lifetime). Smol Machines serves signed, expiring port links for up to 16 preview ports; explicit public access on it returns 422 preview_unsupported. Boxd, Luxor, Vercel Sandbox, Fly.io Sprites and Archil serve public links only, so explicit signed access on them returns 422 preview_unsupported; Vercel Sandbox, Fly.io Sprites and Archil register the port on the running sandbox and return links with no native expiry (expiresAt is null). InstaBox rotates the port token on each signed request with rotateToken: true, invalidating previous signed links for that port. boat.dev does not offer Preview URLs at all, so any preview request on a boat.dev Session returns 422 preview_unsupported. Successful HTTP 200 preview responses send Cache-Control: no-store. Requires the owning API key and matching Provider headers for BYOK Sessions. Preview requests are limited to 20 per minute per API key.",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      requestBody: { schema: ref("PreviewRequest"), required: true },
      responses: {
        "200": {
          description: "The ephemeral Preview URL and its access mode.",
          headers: {
            "Cache-Control": {
              required: true,
              schema: { type: "string", const: "no-store" },
            },
          },
          content: jsonContent(ref("PreviewUrl")),
        },
        "502": {
          description:
            "Provider preview request failed (provider_infra_error, retryable).",
          content: jsonContent(ref("Error")),
        },
        "503": {
          description:
            "Provider preview service is unavailable (provider_infra_error, retryable).",
          content: jsonContent(ref("Error")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "NotFound",
        "Conflict",
        "PreviewUnprocessable",
        "RateLimited",
        "InternalError",
      ],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/renew",
      operationId: "renewSession",
      summary: "Renew a Session TTL",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      requestBody: { schema: ref("RenewRequest"), required: true },
      responses: {
        "200": {
          description: "Renewed.",
          content: jsonContent(ref("RenewResult")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "NotFound",
        "Conflict",
        "RateLimited",
      ],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/close",
      operationId: "closeSession",
      summary: "Close a Session",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      responses: {
        "200": {
          description: "Closed.",
          content: jsonContent(ref("KillResult")),
        },
      },
      errors: ["Unauthorized", "Forbidden", "NotFound", "Conflict"],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/kill",
      operationId: "killSession",
      summary: "Kill a Session",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      responses: {
        "200": {
          description: "Killed.",
          content: jsonContent(ref("KillResult")),
        },
      },
      errors: ["Unauthorized", "Forbidden", "NotFound", "Conflict"],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/exec",
      operationId: "execSession",
      summary: "Run a foreground command in a Session",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId],
      requestBody: { schema: ref("ExecRequest"), required: true },
      responses: {
        "200": {
          description: "Command result.",
          content: jsonContent(ref("ExecResult")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "NotFound",
        "Conflict",
        "Timeout",
      ],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/commands",
      operationId: "startSessionCommand",
      summary: "Start a detached Session Command",
      description: "At most 4 active commands per Session.",
      tag: "Sessions",
      byok: "sessions",
      idempotency: true,
      pathParams: [sessionId],
      requestBody: { schema: ref("CommandRequest"), required: true },
      responses: {
        "200": {
          description: "Existing command for a repeated Idempotency-Key.",
          content: jsonContent(ref("SessionCommandStarted")),
        },
        "202": {
          description: "Command started.",
          content: jsonContent(ref("SessionCommandStarted")),
        },
      },
      errors: [
        "BadRequest",
        "Unauthorized",
        "Forbidden",
        "NotFound",
        "Conflict",
        "RateLimited",
      ],
    },
    {
      method: "get",
      path: "/v1/sessions/{id}/commands/{commandId}",
      operationId: "getSessionCommand",
      summary: "Get a Session Command",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId, idParam("commandId", "Session Command ID.")],
      queryParams: [
        {
          name: "afterSeq",
          in: "query",
          required: false,
          schema: { type: "integer", minimum: 0 },
        },
      ],
      responses: {
        "200": {
          description: "Command status and incremental output.",
          content: jsonContent(ref("CommandDetail")),
        },
      },
      errors: ["BadRequest", "Unauthorized", "Forbidden", "NotFound"],
    },
    {
      method: "post",
      path: "/v1/sessions/{id}/commands/{commandId}/kill",
      operationId: "killSessionCommand",
      summary: "Kill a Session Command",
      tag: "Sessions",
      byok: "sessions",
      pathParams: [sessionId, idParam("commandId", "Session Command ID.")],
      responses: {
        "200": {
          description: "Killed.",
          content: jsonContent(ref("KillResult")),
        },
      },
      errors: ["Unauthorized", "Forbidden", "NotFound", "Conflict"],
    },
    ...(["files", "archive"] as const).flatMap((kind): OperationSpec[] => {
      const isFiles = kind === "files";
      const target: Json = {
        name: isFiles ? "path" : "dir",
        in: "query",
        required: true,
        description: isFiles
          ? "Absolute sandbox file path, for example /tmp/a.txt."
          : "Absolute sandbox directory, for example /tmp/project.",
        schema: { type: "string" },
      };
      const contentType = isFiles
        ? "application/octet-stream"
        : "application/gzip";
      const binary = { type: "string", format: "binary" };
      return [
        {
          method: "put",
          path: `/v1/sessions/{id}/${kind}`,
          operationId: isFiles ? "uploadSessionFile" : "uploadSessionArchive",
          summary: isFiles
            ? "Upload a file into a Session"
            : "Upload and unpack a .tar.gz into a Session",
          description: "At most 25 MiB.",
          tag: "Sessions",
          byok: "sessions",
          pathParams: [sessionId],
          queryParams: [target],
          requestBody: { schema: binary, required: true, contentType },
          responses: {
            "200": {
              description: "Stored.",
              content: jsonContent({
                type: "object",
                additionalProperties: true,
              }),
            },
          },
          errors: [
            "BadRequest",
            "Unauthorized",
            "Forbidden",
            "NotFound",
            "PayloadTooLarge",
            "Unprocessable",
          ],
        },
        {
          method: "get",
          path: `/v1/sessions/{id}/${kind}`,
          operationId: isFiles
            ? "downloadSessionFile"
            : "downloadSessionArchive",
          summary: isFiles
            ? "Download a file from a Session"
            : "Download a Session directory as .tar.gz",
          description: "At most 25 MiB.",
          tag: "Sessions",
          byok: "sessions",
          pathParams: [sessionId],
          queryParams: [target],
          responses: {
            "200": {
              description: "Raw bytes.",
              content: { [contentType]: { schema: binary } },
            },
          },
          errors: [
            "BadRequest",
            "Unauthorized",
            "Forbidden",
            "NotFound",
            "PayloadTooLarge",
          ],
        },
      ];
    }),
  ];
  const unthrottledPosts = new Set(["/v1/route-preview", "/v1/plan"]);
  return operations.map((operation) => {
    const throttled =
      operation.method !== "get" && !unthrottledPosts.has(operation.path);
    return {
      ...operation,
      errors: [
        ...new Set([
          ...operation.errors.filter(
            (name) => throttled || name !== "RateLimited",
          ),
          ...commonErrors,
          ...(throttled ? ["RateLimited"] : []),
        ]),
      ],
    };
  });
}

function byokParameterRefs(): Json[] {
  return byokHeaderNames().map((name) => ({
    $ref: `#/components/parameters/${name.replace(/-/g, "")}`,
  }));
}

/** Builds the OpenAPI 3.1 description of every `/v1/*` route. */
export function buildOpenApi(): Json {
  const paths: Record<string, Record<string, Json>> = {};
  for (const spec of buildOperations()) {
    const parameters: Json[] = [
      ...(spec.pathParams ?? []),
      ...(spec.queryParams ?? []),
      ...(spec.idempotency
        ? [{ $ref: "#/components/parameters/IdempotencyKey" }]
        : []),
      ...(spec.byok ? byokParameterRefs() : []),
    ];
    const responses: Json = { ...spec.responses };
    for (const name of spec.errors) {
      const meta = ERROR_RESPONSES[name];
      responses[meta.status] = responseRef(name);
    }
    const operation: Json = {
      operationId: spec.operationId,
      summary: spec.summary,
      ...(spec.description ? { description: spec.description } : {}),
      tags: [spec.tag],
      ...(parameters.length > 0 ? { parameters } : {}),
      ...(spec.requestBody
        ? {
            requestBody: {
              required: spec.requestBody.required ?? false,
              content: {
                [spec.requestBody.contentType ?? "application/json"]: {
                  schema: spec.requestBody.schema,
                },
              },
            },
          }
        : {}),
      responses: Object.fromEntries(
        Object.entries(responses).sort(([a], [b]) => a.localeCompare(b)),
      ),
    };
    paths[spec.path] = {
      ...(paths[spec.path] ?? {}),
      [spec.method]: operation,
    };
  }

  const parameters: Record<string, Json> = {
    IdempotencyKey: {
      name: "Idempotency-Key",
      in: "header",
      required: false,
      description:
        "Retry safely: a repeated key returns the original resource. Reusing a key with a different size, require, image or BYOK mode returns 409 idempotency_conflict.",
      schema: { type: "string" },
    },
  };
  const boatByokHeaders = getProviderByokHeaderNames("boat");
  for (const name of byokHeaderNames()) {
    parameters[name.replace(/-/g, "")] = {
      name,
      in: "header",
      required: false,
      description:
        "Stateless BYOK credential for Runs, Sessions and their Plans. Never stored. Races always use Kubik's shared keys." +
        (boatByokHeaders.includes(name)
          ? " A deployment can set BOAT_API_KEY on Convex for shared boat.dev usage. Strict BYOK requests require a caller key."
          : ""),
      schema: { type: "string" },
    };
  }

  const responses: Record<string, Json> = {};
  for (const [name, meta] of Object.entries(ERROR_RESPONSES)) {
    responses[name] = {
      description: meta.description,
      content: jsonContent(ref("Error")),
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Kubik HTTP API",
      version: "1.0.0",
      description:
        "Route commands to cloud sandboxes across Providers with Routing Policies, failover, Races and stateful Sessions. Guides: " +
        `${SITE_ORIGIN}/llms.txt`,
    },
    servers: [{ url: API_ORIGIN }],
    security: [{ BearerAuth: [] }],
    tags: [
      { name: "Routing", description: "Providers, Route Preview and Plan." },
      { name: "Runs", description: "Ephemeral single-command Runs." },
      { name: "Races", description: "Parallel Provider Races." },
      {
        name: "Sessions",
        description: "Stateful sandboxes with files and commands.",
      },
    ],
    paths,
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Authorization: Bearer kbk_...",
        },
      },
      parameters,
      responses,
      schemas: buildSchemas(),
    },
  };
}

/** Generates every agent-readable file under `public/`. */
export function generateAgentDocs(): GeneratedFile[] {
  const pages = getDocsPages(API_ORIGIN);
  return [
    { path: "public/llms.txt", content: renderLlmsTxt(pages) },
    { path: "public/llms-full.txt", content: renderLlmsFullTxt(pages) },
    ...pages.map((page) => ({
      path: `public/docs/${page.slug}.md`,
      content: renderDocPageMarkdown(page),
    })),
    {
      path: "public/openapi.json",
      content: `${JSON.stringify(buildOpenApi(), null, 2)}\n`,
    },
  ];
}

function main(): void {
  const root = path.resolve(import.meta.dirname, "..");
  const files = generateAgentDocs();
  for (const file of files) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.content, "utf8");
  }
  console.log(`Wrote ${files.length} agent-readable files.`);
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
