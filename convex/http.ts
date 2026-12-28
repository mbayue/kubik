import { httpRouter } from "convex/server";
import {
  hashSessionEnvPayload,
  parseSessionEnvPayload,
  scrubSecretStrings,
  type EnvRecord,
} from "@kubik-dev/sdk/providers/sessionEnv";
import { redactStreamText } from "@kubik-dev/sdk/providers/streamRedactor";
import { ConvexError } from "convex/values";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { httpAction, type ActionCtx } from "./_generated/server";
import { sha256Hex, type ApiKeyScope } from "./apiKeys";
import {
  getSessionMaxTtlSeconds,
  MAX_SESSION_TRANSFER_BYTES,
} from "./guardrails";
import {
  SANDBOX_SIZES,
  parsePreviewPort,
  type Capability,
  type PreviewAccessRequest,
  type ProviderCredentials,
  type ProviderId,
  type SandboxSize,
} from "./providers/adapter";
import { withCatalogDescriptor } from "./providers/registry";
import { collectServerSecrets } from "./providers/sentry";
import { storeRelayBlob } from "./relayStorage";
import {
  parseCustomImageRef,
  parseRequiredCapabilities,
} from "./routing/engine";
import { validateModalByokPair, validateVercelByokTriple } from "./validators";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Idempotency-Key, X-Kubik-Daytona-Key, X-Kubik-Blaxel-Key, X-Kubik-Blaxel-Workspace, X-Kubik-Instabox-Key, X-Kubik-Boxd-Key, X-Kubik-Boxd-Region, X-Kubik-Luxor-Key, X-Kubik-Modal-Token-Id, X-Kubik-Modal-Token-Secret, X-Kubik-Modal-Environment, X-Kubik-Vercel-Token, X-Kubik-Vercel-Team-Id, X-Kubik-Vercel-Project-Id, X-Kubik-Sprites-Key",
  "Access-Control-Max-Age": "86400",
};

const MAX_SYNC_WAIT_MS = 45_000;

function nextSyncPollDelayMs(elapsedMs: number): number {
  if (elapsedMs < 3_000) return 250;
  if (elapsedMs < 10_000) return 500;
  return 1_000;
}

function safeDecodePathSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const MAX_DESCRIBED_VALUE_LENGTH = 64;
const DESCRIBE_BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
// eslint-disable-next-line no-control-regex
const DESCRIBE_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

/** Echoes a rejected request value in a 400 message: redacted, control characters removed, at most 64 characters. */
function describeInvalid(value: unknown): string {
  const raw =
    typeof value === "string" ? value : (JSON.stringify(value) ?? typeof value);
  const scrubbed = redactHttpErrorMessage(
    raw.replace(DESCRIBE_BEARER_PATTERN, "Bearer [REDACTED]"),
  ).replace(DESCRIBE_CONTROL_PATTERN, " ");
  return scrubbed.length > MAX_DESCRIBED_VALUE_LENGTH
    ? `${scrubbed.slice(0, MAX_DESCRIBED_VALUE_LENGTH - 3)}...`
    : scrubbed;
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...headers,
    },
  });
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  details?: Record<string, unknown>,
): Response {
  return jsonResponse(
    {
      error: {
        code,
        message,
        retryable,
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

function redactHttpErrorMessage(text: string): string {
  let scrubbed = text;
  for (const secret of collectServerSecrets()) {
    scrubbed = scrubbed.split(secret).join("[REDACTED]");
  }
  scrubbed = scrubbed.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    "Bearer [REDACTED]",
  );
  scrubbed = scrubbed.replace(/FlyV1\s+\S+/gi, "FlyV1 [REDACTED]");
  scrubbed = scrubbed.replace(
    /(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]{3,}|(?:lx|tk)_[A-Za-z0-9]{20,}|(?:ak|as)-[A-Za-z0-9]{16,}|(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]{20,}|fm2_[A-Za-z0-9+\u002f=_-]{20,})/g,
    "[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-kubik-sprites-key)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\s"']+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:daytonaproxy\d+\.net|instabox\.tech)\b)/gi,
    "$1[REDACTED]$2",
  );
  scrubbed = scrubbed.replace(
    /("(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id|x-kubik-sprites-key)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
    "$1[REDACTED]$3",
  );
  scrubbed = scrubbed.replace(
    /((?:api[-_]?key|token|secret|authorization|ownerSecret)=)([^&\s"']+)/gi,
    "$1[REDACTED]",
  );
  return scrubbed;
}

async function readBoundedRequestBlob(
  request: Request,
  maxBytes: number,
  contentType = "application/octet-stream",
): Promise<Blob | null> {
  if (!request.body) {
    return new Blob([], { type: contentType });
  }
  const reader = request.body.getReader();
  const chunks: BlobPart[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(new Uint8Array(value));
    }
    return new Blob(chunks, { type: contentType });
  } finally {
    reader.releaseLock();
  }
}

/**
 * Maps any error thrown by a route handler onto an HTTP error response.
 * `extraSecrets` holds the raw request secret values of the failing call, as
 * the last line of defense: any message or details string that still echoes
 * one is scrubbed before the error JSON leaves the boundary (ADR-0012).
 */
function mapConvexErrorToResponse(
  err: unknown,
  extraSecrets?: readonly string[],
): Response {
  let payload: Record<string, unknown> | null = null;

  if (err instanceof ConvexError && err.data && typeof err.data === "object") {
    payload = err.data as Record<string, unknown>;
  } else if (
    err &&
    typeof err === "object" &&
    "data" in err &&
    (err as { data?: unknown }).data &&
    typeof (err as { data?: unknown }).data === "object"
  ) {
    payload = (err as { data: Record<string, unknown> }).data;
  } else if (err instanceof Error) {
    const jsonMatch = /\{[\s\S]*"code"[\s\S]*\}/.exec(err.message);
    if (jsonMatch) {
      try {
        payload = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
      } catch {
        payload = null;
      }
    }
  }

  const hasExtraSecrets = (extraSecrets?.length ?? 0) > 0;
  const code =
    typeof payload?.code === "string" ? payload.code : "internal_error";
  const rawMessage =
    typeof payload?.message === "string"
      ? payload.message
      : err instanceof Error
        ? err.message
        : "Unexpected server error";
  const message = hasExtraSecrets
    ? redactStreamText(redactHttpErrorMessage(rawMessage), { extraSecrets })
    : redactHttpErrorMessage(rawMessage);
  const retryAfterMs =
    typeof payload?.retryAfterMs === "number"
      ? payload.retryAfterMs
      : undefined;
  const rawDetails =
    payload?.details &&
    typeof payload.details === "object" &&
    !Array.isArray(payload.details)
      ? (payload.details as Record<string, unknown>)
      : undefined;
  const details =
    rawDetails !== undefined && hasExtraSecrets
      ? (scrubSecretStrings(
          rawDetails,
          extraSecrets as readonly string[],
        ) as Record<string, unknown>)
      : rawDetails;

  switch (code) {
    case "bad_request":
      return errorResponse(400, code, message, false);
    case "unauthorized":
      return errorResponse(401, code, message, false);
    case "forbidden":
      return errorResponse(403, code, message, false);
    case "size_requires_byok":
      return errorResponse(403, code, message, false);
    case "not_found":
      return errorResponse(404, code, message, false);
    case "conflict":
      return errorResponse(409, code, message, false);
    case "idempotency_conflict":
      return errorResponse(409, code, message, false);
    case "payload_too_large":
      return errorResponse(413, code, message, false);
    case "no_provider":
      return errorResponse(422, code, message, false);
    case "size_unsupported":
      return errorResponse(422, code, message, false, details);
    case "image_unsupported":
      return errorResponse(422, code, message, false, details);
    case "capabilities_unsupported":
      return errorResponse(422, code, message, false, details);
    case "preview_unsupported":
      return errorResponse(422, code, message, false, details);
    case "concurrency_limit":
      return errorResponse(
        429,
        code,
        message,
        true,
        retryAfterMs !== undefined ? { retryAfterMs } : undefined,
      );
    case "rate_limited":
      return errorResponse(
        429,
        code,
        message,
        true,
        retryAfterMs !== undefined ? { retryAfterMs } : undefined,
      );
    case "budget_exceeded":
      return errorResponse(
        429,
        code,
        message,
        false,
        retryAfterMs !== undefined ? { retryAfterMs } : undefined,
      );
    case "provider_setup_error":
      return errorResponse(422, code, message, false);
    case "provider_infra_error": {
      const status = payload?.status;
      const validStatus =
        typeof status === "number" &&
        Number.isInteger(status) &&
        status >= 400 &&
        status <= 599;
      return errorResponse(validStatus ? status : 503, code, message, true);
    }
    case "all_providers_failed":
      return errorResponse(503, code, message, true);
    case "timeout":
      return errorResponse(504, code, message, true);
    default:
      return errorResponse(500, "internal_error", message, false);
  }
}

type AuthenticatedKey = {
  ok: true;
  apiKeyId: Id<"apiKeys">;
  name: string;
  prefix: string;
  ownerId: string;
  scopes: ApiKeyScope[];
};

async function authenticateBearerKey(
  ctx: ActionCtx,
  request: Request,
): Promise<AuthenticatedKey | { ok: false; response: Response }> {
  const authHeader = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  if (!match) {
    return {
      ok: false,
      response: errorResponse(
        401,
        "unauthorized",
        "Missing or malformed Authorization: Bearer kbk_... header",
        false,
      ),
    };
  }

  const rawKey = match[1].trim();
  if (!rawKey.startsWith("kbk_")) {
    return {
      ok: false,
      response: errorResponse(
        401,
        "unauthorized",
        "Invalid API key format",
        false,
      ),
    };
  }

  const keyHash = await sha256Hex(rawKey);
  const verified = await ctx.runMutation(
    internal.apiKeys.internalVerifyApiKey,
    { keyHash },
  );

  if (!verified) {
    return {
      ok: false,
      response: errorResponse(
        401,
        "unauthorized",
        "API key is invalid or revoked",
        false,
      ),
    };
  }

  return { ok: true, ...verified };
}

async function parseJsonObject(
  request: Request,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: errorResponse(
          400,
          "bad_request",
          "Request body must be a JSON object",
          false,
        ),
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "bad_request", "Malformed JSON body", false),
    };
  }
}

async function parseJsonObjectOptional(
  request: Request,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; response: Response }
> {
  try {
    const raw = await request.text();
    if (!raw.trim()) {
      return { ok: true, data: {} };
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: errorResponse(
          400,
          "bad_request",
          "Request body must be a JSON object",
          false,
        ),
      };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return {
      ok: false,
      response: errorResponse(400, "bad_request", "Malformed JSON body", false),
    };
  }
}

interface ExtractedByok {
  hasAnyHeader: boolean;
  byokProviders: ProviderId[];
  credentials?: ProviderCredentials;
}

function extractModalByokHeaders(request: Request) {
  const credentials = {
    modalTokenId:
      request.headers.get("x-kubik-modal-token-id")?.trim() ?? undefined,
    modalTokenSecret:
      request.headers.get("x-kubik-modal-token-secret")?.trim() ?? undefined,
    modalEnvironment:
      request.headers.get("x-kubik-modal-environment")?.trim() ?? undefined,
  };
  validateModalByokPair(credentials);
  return credentials;
}

function extractVercelByokHeaders(request: Request) {
  const credentials = {
    vercelToken:
      request.headers.get("x-kubik-vercel-token")?.trim() ?? undefined,
    vercelTeamId:
      request.headers.get("x-kubik-vercel-team-id")?.trim() ?? undefined,
    vercelProjectId:
      request.headers.get("x-kubik-vercel-project-id")?.trim() ?? undefined,
  };
  validateVercelByokTriple(credentials);
  return credentials;
}

function extractByokHeaders(request: Request): ExtractedByok {
  const { modalTokenId, modalTokenSecret, modalEnvironment } =
    extractModalByokHeaders(request);
  const { vercelToken, vercelTeamId, vercelProjectId } =
    extractVercelByokHeaders(request);
  const daytonaApiKey =
    request.headers.get("x-kubik-daytona-key")?.trim() || undefined;
  const blaxelApiKey =
    request.headers.get("x-kubik-blaxel-key")?.trim() || undefined;
  const blaxelWorkspace =
    request.headers.get("x-kubik-blaxel-workspace")?.trim() || undefined;
  const instaboxApiKey =
    request.headers.get("x-kubik-instabox-key")?.trim() || undefined;
  const boxdApiKey =
    request.headers.get("x-kubik-boxd-key")?.trim() || undefined;
  const boxdRegion =
    request.headers.get("x-kubik-boxd-region")?.trim() || undefined;
  const luxorApiKey =
    request.headers.get("x-kubik-luxor-key")?.trim() || undefined;
  const spritesToken =
    request.headers.get("x-kubik-sprites-key")?.trim() || undefined;

  const hasAnyHeader = Boolean(
    daytonaApiKey ||
    blaxelApiKey ||
    blaxelWorkspace ||
    instaboxApiKey ||
    boxdApiKey ||
    boxdRegion ||
    luxorApiKey ||
    modalTokenId ||
    vercelToken ||
    spritesToken,
  );

  const byokProviders: ProviderId[] = [];
  if (daytonaApiKey) byokProviders.push("daytona");
  if (blaxelApiKey && blaxelWorkspace) byokProviders.push("blaxel");
  if (instaboxApiKey) byokProviders.push("instabox");
  if (boxdApiKey) byokProviders.push("boxd");
  if (luxorApiKey) byokProviders.push("luxor");
  if (modalTokenId && modalTokenSecret) byokProviders.push("modal");
  if (vercelToken && vercelTeamId && vercelProjectId) {
    byokProviders.push("vercel");
  }
  if (spritesToken) byokProviders.push("sprites");

  if (!hasAnyHeader) {
    return { hasAnyHeader: false, byokProviders: [] };
  }

  return {
    hasAnyHeader: true,
    byokProviders,
    credentials: {
      ...(daytonaApiKey ? { daytonaApiKey } : {}),
      ...(blaxelApiKey ? { blaxelApiKey } : {}),
      ...(blaxelWorkspace ? { blaxelWorkspace } : {}),
      ...(instaboxApiKey ? { instaboxApiKey } : {}),
      ...(boxdApiKey ? { boxdApiKey } : {}),
      ...(boxdRegion ? { boxdRegion } : {}),
      ...(luxorApiKey ? { luxorApiKey } : {}),
      ...(modalTokenId ? { modalTokenId } : {}),
      ...(modalTokenSecret ? { modalTokenSecret } : {}),
      ...(modalEnvironment ? { modalEnvironment } : {}),
      ...(vercelToken ? { vercelToken } : {}),
      ...(vercelTeamId ? { vercelTeamId } : {}),
      ...(vercelProjectId ? { vercelProjectId } : {}),
      ...(spritesToken ? { spritesToken } : {}),
      byokOnly: true,
    },
  };
}

function hasScope(auth: AuthenticatedKey, scope: ApiKeyScope): boolean {
  return auth.scopes.includes(scope);
}

function hasAnySessionScope(auth: AuthenticatedKey): boolean {
  return hasScope(auth, "sessions") || hasScope(auth, "sessions:demo");
}

function assertSessionOwnership(
  auth: AuthenticatedKey,
  session: Doc<"sessions">,
): Response | null {
  if (!hasAnySessionScope(auth)) {
    return errorResponse(
      403,
      "forbidden",
      "API key lacks sessions or sessions:demo scope",
      false,
    );
  }
  if (session.apiKeyId !== auth.apiKeyId) {
    return errorResponse(
      403,
      "forbidden",
      "API key does not own this session",
      false,
    );
  }
  return null;
}

function assertSessionOperationAccess(
  auth: AuthenticatedKey,
  session: Doc<"sessions">,
  byok: ExtractedByok,
): Response | null {
  const ownershipErr = assertSessionOwnership(auth, session);
  if (ownershipErr) return ownershipErr;

  if (session.isByok) {
    if (
      session.selectedProvider &&
      !byok.byokProviders.includes(session.selectedProvider)
    ) {
      return errorResponse(
        403,
        "forbidden",
        `Stateless BYOK headers for "${session.selectedProvider}" are required for this BYOK session`,
        false,
      );
    }
    return null;
  }

  if (session.selectedProvider && !hasScope(auth, "sessions")) {
    return errorResponse(
      403,
      "forbidden",
      'Deployment-credential sessions require the "sessions" API key scope',
      false,
    );
  }

  return null;
}

const VALID_PROVIDERS = new Set<ProviderId>([
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
  "modal",
  "vercel",
  "sprites",
  "docker",
]);
const VALID_RUNTIMES = new Set(["bash", "python", "node"]);
const VALID_STRATEGIES = new Set(["fastest", "cheapest", "failover_chain"]);

const VALID_VISIBILITIES = new Set(["public", "private"]);
const VALID_SIZES = new Set<SandboxSize>(SANDBOX_SIZES);

function parseOptionalVisibility(
  value: unknown,
):
  | { ok: true; value?: "public" | "private" }
  | { ok: false; response: Response } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  if (typeof value !== "string" || !VALID_VISIBILITIES.has(value)) {
    return {
      ok: false,
      response: errorResponse(
        400,
        "bad_request",
        'visibility must be "public" or "private"',
        false,
      ),
    };
  }
  return { ok: true, value: value as "public" | "private" };
}

function parseOptionalSize(
  value: unknown,
): { ok: true; value?: SandboxSize } | { ok: false; response: Response } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  if (typeof value !== "string" || !VALID_SIZES.has(value as SandboxSize)) {
    return {
      ok: false,
      response: errorResponse(
        400,
        "bad_request",
        `Invalid size "${describeInvalid(value)}". Expected one of: ${SANDBOX_SIZES.join(", ")}`,
        false,
      ),
    };
  }
  return { ok: true, value: value as SandboxSize };
}

function parseOptionalRequire(
  value: unknown,
): { ok: true; value?: Capability[] } | { ok: false; response: Response } {
  const parsed = parseRequiredCapabilities(value);
  if (!parsed.ok) {
    return {
      ok: false,
      response: errorResponse(400, "bad_request", parsed.message, false),
    };
  }
  return {
    ok: true,
    ...(parsed.value.length > 0 ? { value: parsed.value } : {}),
  };
}

function parseOptionalImage(
  value: unknown,
): { ok: true; value?: string } | { ok: false; response: Response } {
  if (value === undefined || value === null) {
    return { ok: true };
  }
  const parsed = parseCustomImageRef(value);
  if (!parsed.ok) {
    return {
      ok: false,
      response: errorResponse(400, "bad_request", parsed.message, false),
    };
  }
  return { ok: true, value: parsed.image };
}

/** Validated in-memory env/secrets payload for one Session HTTP request. */
interface SessionEnvRequestPayload {
  env?: EnvRecord;
  secrets?: EnvRecord;
  envNames: string[];
  secretNames: string[];
  envHash?: string;
}

/**
 * Validates optional `body.env` / `body.secrets` and hashes the payload. Values
 * stay in memory for the Node action call only (ADR-0012): just sorted names
 * and the internal `envHash` reach Convex tables.
 */
async function parseSessionEnvRequest(
  body: Record<string, unknown>,
): Promise<
  | { ok: true; value: SessionEnvRequestPayload }
  | { ok: false; response: Response }
> {
  const parsed = parseSessionEnvPayload(body.env, body.secrets);
  if (!parsed.ok) {
    // parseSessionEnvPayload messages name variables and limits, never values.
    return {
      ok: false,
      response: errorResponse(400, "bad_request", parsed.message, false),
    };
  }
  const envHash = await hashSessionEnvPayload(parsed.value);
  return {
    ok: true,
    value: {
      ...(parsed.value.env ? { env: parsed.value.env } : {}),
      ...(parsed.value.secrets ? { secrets: parsed.value.secrets } : {}),
      envNames: parsed.value.envNames,
      secretNames: parsed.value.secretNames,
      ...(envHash ? { envHash } : {}),
    },
  };
}

/**
 * Strips `ownerId`, `apiKeyId`, and the internal `envHash` (ADR-0012) from a
 * doc before it leaves the HTTP boundary. `envNames` and `secretNames` stay.
 */
function sanitizeHttpDoc<T extends Record<string, unknown>>(
  doc: T,
): Omit<T, "ownerId" | "apiKeyId" | "envHash"> {
  const {
    ownerId: _ownerId,
    apiKeyId: _apiKeyId,
    envHash: _envHash,
    ...rest
  } = doc;
  return rest;
}

function sanitizeHttpRunDetail<T extends { run: Record<string, unknown> }>(
  detail: T,
): T {
  return {
    ...detail,
    run: sanitizeHttpDoc(detail.run),
  };
}

function sanitizeHttpRaceDetail<
  T extends {
    race: Record<string, unknown>;
    lanes: Array<{ run: Record<string, unknown> }>;
  },
>(detail: T): T {
  return {
    ...detail,
    race: sanitizeHttpDoc(detail.race),
    lanes: detail.lanes.map((lane) => ({
      ...lane,
      run: sanitizeHttpDoc(lane.run),
    })),
  };
}

function sanitizeHttpSessionDetail<
  T extends {
    session: Record<string, unknown>;
    commands?: Array<Record<string, unknown>>;
  },
>(detail: T): T {
  return {
    ...detail,
    session: sanitizeHttpDoc(detail.session),
    ...(detail.commands
      ? {
          commands: detail.commands.map((command) => sanitizeHttpDoc(command)),
        }
      : {}),
  };
}

/** Sanitizes the `command` doc of a Session Command detail response. */
function sanitizeHttpCommandDetail<
  T extends { command: Record<string, unknown> },
>(detail: T): T {
  return {
    ...detail,
    command: sanitizeHttpDoc(detail.command),
  };
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

const corsPreflight = httpAction(async () => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
});

const http = httpRouter();

for (const staticPath of [
  "/v1/providers",
  "/v1/route-preview",
  "/v1/plan",
  "/v1/runs",
  "/v1/races",
  "/v1/sessions",
]) {
  http.route({ path: staticPath, method: "OPTIONS", handler: corsPreflight });
}
http.route({
  pathPrefix: "/v1/runs/",
  method: "OPTIONS",
  handler: corsPreflight,
});
http.route({
  pathPrefix: "/v1/races/",
  method: "OPTIONS",
  handler: corsPreflight,
});
http.route({
  pathPrefix: "/v1/sessions/",
  method: "OPTIONS",
  handler: corsPreflight,
});

http.route({
  path: "/v1/providers",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const providers = withCatalogDescriptor(
        await ctx.runQuery(api.providers.listProviders, {}),
      );
      return jsonResponse({ providers });
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  path: "/v1/route-preview",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const bodyRes = await parseJsonObject(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      let pinnedProvider: ProviderId | null | undefined;
      if (body.provider !== undefined && body.provider !== null) {
        if (
          typeof body.provider !== "string" ||
          !VALID_PROVIDERS.has(body.provider as ProviderId)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid provider "${describeInvalid(body.provider)}"`,
            false,
          );
        }
        pinnedProvider = body.provider as ProviderId;
      } else if (body.provider === null) {
        pinnedProvider = null;
      }

      let policyOverride: "fastest" | "cheapest" | "failover_chain" | undefined;
      if (body.policy !== undefined && body.policy !== null) {
        if (
          typeof body.policy !== "string" ||
          !VALID_STRATEGIES.has(body.policy)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid routing policy "${describeInvalid(body.policy)}"`,
            false,
          );
        }
        policyOverride = body.policy as
          "fastest" | "cheapest" | "failover_chain";
      }

      const sizeRes = parseOptionalSize(body.size);
      if (!sizeRes.ok) return sizeRes.response;

      const expectedSeconds =
        typeof body.expectedSeconds === "number" &&
        Number.isFinite(body.expectedSeconds)
          ? body.expectedSeconds
          : undefined;

      const dayKey = new Date().toISOString().slice(0, 10);
      const preview = await ctx.runQuery(
        internal.routing.internalGetRoutePreview,
        {
          workspaceKey: auth.ownerId,
          pinnedProvider,
          policyOverride,
          size: sizeRes.value,
          expectedSeconds,
          dayKey,
        },
      );
      return jsonResponse(preview);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

const VALID_PLAN_KINDS = new Set(["run", "race", "session"]);

http.route({
  path: "/v1/plan",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const bodyRes = await parseJsonObjectOptional(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      const kindRaw = body.kind ?? "run";
      if (typeof kindRaw !== "string" || !VALID_PLAN_KINDS.has(kindRaw)) {
        return errorResponse(
          400,
          "bad_request",
          `Invalid kind "${describeInvalid(kindRaw)}". Expected one of: run, race, session`,
          false,
        );
      }
      const kind = kindRaw as "run" | "race" | "session";
      if (kind === "session" && !hasAnySessionScope(auth)) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "sessions" or "sessions:demo" scope',
          false,
        );
      }

      let pinnedProvider: ProviderId | null | undefined;
      if (body.provider !== undefined && body.provider !== null) {
        if (
          typeof body.provider !== "string" ||
          !VALID_PROVIDERS.has(body.provider as ProviderId)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid provider "${describeInvalid(body.provider)}"`,
            false,
          );
        }
        pinnedProvider = body.provider as ProviderId;
      } else if (body.provider === null) {
        pinnedProvider = null;
      }

      let raceProviders: ProviderId[] | undefined;
      if (kind === "race") {
        if (!Array.isArray(body.providers)) {
          return errorResponse(
            400,
            "bad_request",
            "providers must be an array of 2 to 4 provider IDs when kind is race",
            false,
          );
        }
        raceProviders = [];
        for (const item of body.providers) {
          if (
            typeof item !== "string" ||
            !VALID_PROVIDERS.has(item as ProviderId)
          ) {
            return errorResponse(
              400,
              "bad_request",
              `Invalid provider "${describeInvalid(item)}"`,
              false,
            );
          }
          if (raceProviders.includes(item as ProviderId)) {
            return errorResponse(
              400,
              "bad_request",
              `Duplicate provider "${item}" in providers; a race needs 2 to 4 distinct provider IDs`,
              false,
            );
          }
          raceProviders.push(item as ProviderId);
        }
        if (raceProviders.length < 2 || raceProviders.length > 4) {
          return errorResponse(
            400,
            "bad_request",
            "providers must be an array of 2 to 4 distinct provider IDs when kind is race",
            false,
          );
        }
      }

      let policyOverride: "fastest" | "cheapest" | "failover_chain" | undefined;
      if (body.policy !== undefined && body.policy !== null) {
        if (
          typeof body.policy !== "string" ||
          !VALID_STRATEGIES.has(body.policy)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid routing policy "${describeInvalid(body.policy)}"`,
            false,
          );
        }
        policyOverride = body.policy as
          "fastest" | "cheapest" | "failover_chain";
      }

      const sizeRes = parseOptionalSize(body.size);
      if (!sizeRes.ok) return sizeRes.response;

      const imageRes = parseOptionalImage(body.image);
      if (!imageRes.ok) return imageRes.response;
      if (imageRes.value !== undefined && kind !== "session") {
        return errorResponse(
          400,
          "bad_request",
          "image is only supported when kind is session",
          false,
        );
      }

      const requireRes = parseOptionalRequire(body.require);
      if (!requireRes.ok) return requireRes.response;

      const readFiniteNumber = (value: unknown): number | undefined =>
        typeof value === "number" && Number.isFinite(value) ? value : undefined;
      const expectedSeconds = readFiniteNumber(body.expectedSeconds);
      const ttlSeconds = readFiniteNumber(body.ttlSeconds);
      if (
        body.ttlSeconds !== undefined &&
        body.ttlSeconds !== null &&
        (ttlSeconds === undefined || ttlSeconds <= 0)
      ) {
        return errorResponse(
          400,
          "bad_request",
          "ttlSeconds must be a positive finite number",
          false,
        );
      }

      // BYOK headers and the key scope shape routing only for Sessions, matching POST /v1/sessions.
      const byok = extractByokHeaders(request);
      let byokProviders: ProviderId[] | undefined;
      let byokOnly = false;
      if (kind === "session") {
        if (byok.hasAnyHeader && byok.byokProviders.length === 0) {
          return errorResponse(
            400,
            "bad_request",
            "Stateless BYOK headers were supplied but incomplete (e.g., Blaxel requires both X-Kubik-Blaxel-Key and X-Kubik-Blaxel-Workspace).",
            false,
          );
        }
        const useByok = byok.byokProviders.length > 0;
        // A BYOK request, or a sessions:demo key without BYOK, routes only to BYOK Providers.
        byokOnly = useByok || !hasScope(auth, "sessions");
        byokProviders = useByok ? byok.byokProviders : [];
      }

      const dayKey = new Date().toISOString().slice(0, 10);
      const result = await ctx.runQuery(internal.routing.internalGetPlan, {
        workspaceKey: auth.ownerId,
        kind,
        pinnedProvider,
        ...(raceProviders ? { raceProviders } : {}),
        policyOverride,
        size: sizeRes.value,
        ...(imageRes.value !== undefined ? { image: imageRes.value } : {}),
        ...(requireRes.value ? { require: requireRes.value } : {}),
        ttlSeconds,
        expectedSeconds,
        byokProviders,
        ...(byokOnly ? { byokOnly: true } : {}),
        dayKey,
      });
      return jsonResponse(result, 200);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  path: "/v1/runs",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;
      extractModalByokHeaders(request);
      extractVercelByokHeaders(request);
      if (!hasScope(auth, "runs")) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "runs" scope',
          false,
        );
      }

      const bodyRes = await parseJsonObject(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      if (typeof body.command !== "string" || !body.command.trim()) {
        return errorResponse(
          400,
          "bad_request",
          "command must be a non-empty string",
          false,
        );
      }

      const runtimeRaw = body.runtime ?? "bash";
      if (typeof runtimeRaw !== "string" || !VALID_RUNTIMES.has(runtimeRaw)) {
        return errorResponse(
          400,
          "bad_request",
          `runtime must be one of: bash, python, node`,
          false,
        );
      }

      let pinnedProvider: ProviderId | null | undefined;
      if (body.provider !== undefined && body.provider !== null) {
        if (
          typeof body.provider !== "string" ||
          !VALID_PROVIDERS.has(body.provider as ProviderId)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid provider "${describeInvalid(body.provider)}"`,
            false,
          );
        }
        pinnedProvider = body.provider as ProviderId;
      }

      let policyOverride: "fastest" | "cheapest" | "failover_chain" | undefined;
      if (body.policy !== undefined && body.policy !== null) {
        if (
          typeof body.policy !== "string" ||
          !VALID_STRATEGIES.has(body.policy)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid policy "${describeInvalid(body.policy)}"`,
            false,
          );
        }
        policyOverride = body.policy as
          "fastest" | "cheapest" | "failover_chain";
      }

      const visRes = parseOptionalVisibility(body.visibility);
      if (!visRes.ok) return visRes.response;

      const sizeRes = parseOptionalSize(body.size);
      if (!sizeRes.ok) return sizeRes.response;

      const requireRes = parseOptionalRequire(body.require);
      if (!requireRes.ok) return requireRes.response;

      const timeoutSeconds =
        typeof body.timeoutSeconds === "number" &&
        Number.isFinite(body.timeoutSeconds)
          ? body.timeoutSeconds
          : undefined;
      const idempotencyKey =
        request.headers.get("idempotency-key")?.trim() || undefined;
      const wait = body.wait !== false;

      const created = await ctx.runMutation(
        internal.runs.internalSubmitSdkRun,
        {
          apiKeyId: auth.apiKeyId,
          ownerId: auth.ownerId,
          visibility: visRes.value ?? "private",
          idempotencyKey,
          command: body.command,
          runtime: runtimeRaw as "bash" | "python" | "node",
          providerId: pinnedProvider,
          policyOverride,
          size: sizeRes.value,
          ...(requireRes.value ? { require: requireRes.value } : {}),
          timeoutSeconds,
        },
      );

      if (!wait) {
        return jsonResponse(created, 202);
      }

      const startedAt = Date.now();
      const deadline = startedAt + MAX_SYNC_WAIT_MS;
      while (Date.now() < deadline) {
        const currentRun = await ctx.runQuery(internal.runs.internalGetRun, {
          runId: created.runId,
        });
        if (currentRun && isTerminalStatus(currentRun.status)) {
          const detail = await ctx.runQuery(
            internal.runs.internalGetRunDetailWithCursor,
            { runId: String(created.runId) },
          );
          if (detail) {
            return jsonResponse(
              {
                ...sanitizeHttpRunDetail(detail),
                deduplicated: created.deduplicated,
              },
              200,
            );
          }
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const delayMs = Math.min(
          remaining,
          nextSyncPollDelayMs(Date.now() - startedAt),
        );
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      return jsonResponse(created, 202);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/runs/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const url = new URL(request.url);
      const suffix = url.pathname.slice("/v1/runs/".length);
      if (!suffix || suffix.includes("/")) {
        return errorResponse(404, "not_found", "Run not found", false);
      }

      const decodedRunId = safeDecodePathSegment(suffix);
      if (decodedRunId === null) {
        return errorResponse(
          400,
          "bad_request",
          "Malformed run identifier",
          false,
        );
      }

      const afterSeqParam = url.searchParams.get("afterSeq");
      let afterSeq: number | undefined;
      if (afterSeqParam !== null) {
        const parsed = Number(afterSeqParam);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return errorResponse(
            400,
            "bad_request",
            "afterSeq must be a non-negative number",
            false,
          );
        }
        afterSeq = Math.floor(parsed);
      }

      const detail = await ctx.runQuery(
        internal.runs.internalGetRunDetailWithCursor,
        {
          runId: decodedRunId,
          afterSeq,
        },
      );
      if (!detail) {
        return errorResponse(404, "not_found", "Run not found", false);
      }
      if (detail.run.apiKeyId !== auth.apiKeyId) {
        return errorResponse(
          403,
          "forbidden",
          "API key does not own this run",
          false,
        );
      }

      return jsonResponse(sanitizeHttpRunDetail(detail), 200);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/runs/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const url = new URL(request.url);
      const killMatch = /^\/v1\/runs\/([^/]+)\/kill$/.exec(url.pathname);
      if (!killMatch) {
        return errorResponse(404, "not_found", "Unknown runs endpoint", false);
      }

      const runId = safeDecodePathSegment(killMatch[1]);
      if (runId === null) {
        return errorResponse(
          400,
          "bad_request",
          "Malformed run identifier",
          false,
        );
      }

      const result = await ctx.runMutation(
        internal.runs.internalKillRunByStringId,
        {
          runId,
          expectedApiKeyId: auth.apiKeyId,
        },
      );
      if (!result) {
        return errorResponse(404, "not_found", "Run not found", false);
      }

      return jsonResponse(result, 200);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  path: "/v1/races",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;
      extractModalByokHeaders(request);
      extractVercelByokHeaders(request);
      if (!hasScope(auth, "runs")) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "runs" scope',
          false,
        );
      }

      const bodyRes = await parseJsonObject(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      if (typeof body.command !== "string" || !body.command.trim()) {
        return errorResponse(
          400,
          "bad_request",
          "command must be a non-empty string",
          false,
        );
      }

      const runtimeRaw = body.runtime ?? "bash";
      if (typeof runtimeRaw !== "string" || !VALID_RUNTIMES.has(runtimeRaw)) {
        return errorResponse(
          400,
          "bad_request",
          "runtime must be one of: bash, python, node",
          false,
        );
      }

      if (!Array.isArray(body.providers)) {
        return errorResponse(
          400,
          "bad_request",
          "providers must be an array of 2 to 4 provider IDs",
          false,
        );
      }

      const providerIds: ProviderId[] = [];
      for (const item of body.providers) {
        if (
          typeof item !== "string" ||
          !VALID_PROVIDERS.has(item as ProviderId)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid provider "${describeInvalid(item)}"`,
            false,
          );
        }
        providerIds.push(item as ProviderId);
      }

      const visRes = parseOptionalVisibility(body.visibility);
      if (!visRes.ok) return visRes.response;

      const sizeRes = parseOptionalSize(body.size);
      if (!sizeRes.ok) return sizeRes.response;

      const requireRes = parseOptionalRequire(body.require);
      if (!requireRes.ok) return requireRes.response;

      const presetId =
        typeof body.presetId === "string" ? body.presetId : undefined;
      const timeoutSeconds =
        typeof body.timeoutSeconds === "number" &&
        Number.isFinite(body.timeoutSeconds)
          ? body.timeoutSeconds
          : undefined;
      const idempotencyKey =
        request.headers.get("idempotency-key")?.trim() || undefined;

      const created = await ctx.runMutation(
        internal.races.internalSubmitSdkRace,
        {
          apiKeyId: auth.apiKeyId,
          ownerId: auth.ownerId,
          visibility: visRes.value ?? "private",
          idempotencyKey,
          command: body.command,
          runtime: runtimeRaw as "bash" | "python" | "node",
          size: sizeRes.value,
          ...(requireRes.value ? { require: requireRes.value } : {}),
          providerIds,
          presetId,
          timeoutSeconds,
        },
      );
      return jsonResponse(created, 202);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/races/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const url = new URL(request.url);
      const suffix = url.pathname.slice("/v1/races/".length);
      if (!suffix || suffix.includes("/")) {
        return errorResponse(404, "not_found", "Race not found", false);
      }

      const raceId = safeDecodePathSegment(suffix);
      if (raceId === null) {
        return errorResponse(
          400,
          "bad_request",
          "Malformed race identifier",
          false,
        );
      }

      const detail = await ctx.runQuery(
        internal.races.internalGetRaceDetailByStringId,
        { raceId },
      );
      if (!detail) {
        return errorResponse(404, "not_found", "Race not found", false);
      }
      if (detail.race.apiKeyId !== auth.apiKeyId) {
        return errorResponse(
          403,
          "forbidden",
          "API key does not own this race",
          false,
        );
      }

      return jsonResponse(sanitizeHttpRaceDetail(detail), 200);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

// ---------------------------------------------------------------------------
// Stateful 1h+ Sessions API (`/v1/sessions` & `/v1/sessions/*`)
// ---------------------------------------------------------------------------

http.route({
  path: "/v1/sessions",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Raw request secret values, used to scrub any error response body.
    let requestSecretValues: string[] = [];
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;
      if (!hasAnySessionScope(auth)) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "sessions" or "sessions:demo" scope',
          false,
        );
      }

      const bodyRes = await parseJsonObjectOptional(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      let pinnedProvider: ProviderId | null | undefined;
      if (body.provider !== undefined && body.provider !== null) {
        if (
          typeof body.provider !== "string" ||
          !VALID_PROVIDERS.has(body.provider as ProviderId)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid provider "${describeInvalid(body.provider)}"`,
            false,
          );
        }
        pinnedProvider = body.provider as ProviderId;
      } else if (body.provider === null) {
        pinnedProvider = null;
      }

      let policyOverride: "fastest" | "cheapest" | "failover_chain" | undefined;
      if (body.policy !== undefined && body.policy !== null) {
        if (
          typeof body.policy !== "string" ||
          !VALID_STRATEGIES.has(body.policy)
        ) {
          return errorResponse(
            400,
            "bad_request",
            `Invalid policy "${describeInvalid(body.policy)}"`,
            false,
          );
        }
        policyOverride = body.policy as
          "fastest" | "cheapest" | "failover_chain";
      }

      let ttlSeconds: number | undefined;
      if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
        if (
          typeof body.ttlSeconds !== "number" ||
          !Number.isFinite(body.ttlSeconds) ||
          body.ttlSeconds <= 0
        ) {
          return errorResponse(
            400,
            "bad_request",
            "ttlSeconds must be a positive finite number",
            false,
          );
        }
        ttlSeconds = body.ttlSeconds;
      }

      const visRes = parseOptionalVisibility(body.visibility);
      if (!visRes.ok) return visRes.response;

      const sizeRes = parseOptionalSize(body.size);
      if (!sizeRes.ok) return sizeRes.response;

      const imageRes = parseOptionalImage(body.image);
      if (!imageRes.ok) return imageRes.response;

      const requireRes = parseOptionalRequire(body.require);
      if (!requireRes.ok) return requireRes.response;

      const envRes = await parseSessionEnvRequest(body);
      if (!envRes.ok) return envRes.response;
      requestSecretValues = Object.values(envRes.value.secrets ?? {});

      const byok = extractByokHeaders(request);
      if (byok.hasAnyHeader && byok.byokProviders.length === 0) {
        return errorResponse(
          400,
          "bad_request",
          "Stateless BYOK headers were supplied but incomplete (e.g., Blaxel requires both X-Kubik-Blaxel-Key and X-Kubik-Blaxel-Workspace).",
          false,
        );
      }

      const idempotencyKey =
        request.headers.get("idempotency-key")?.trim() || undefined;
      const demoOnly = !hasScope(auth, "sessions");
      const useByok = byok.byokProviders.length > 0;

      if (imageRes.value !== undefined && demoOnly && !useByok) {
        return errorResponse(
          403,
          "forbidden",
          "Custom images need an API key with the sessions scope or BYOK credentials.",
          false,
        );
      }

      if (demoOnly && !useByok) {
        return errorResponse(
          403,
          "forbidden",
          'API key scope "sessions:demo" requires stateless X-Kubik-* BYOK headers. Mint an operator "sessions" key for deployment credentials.',
          false,
        );
      }

      const plan = await ctx.runMutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          ownerId: auth.ownerId,
          apiKeyId: auth.apiKeyId,
          visibility: visRes.value ?? "private",
          idempotencyKey,
          providerId: pinnedProvider,
          policyOverride,
          size: sizeRes.value,
          ...(imageRes.value !== undefined ? { image: imageRes.value } : {}),
          ...(requireRes.value ? { require: requireRes.value } : {}),
          ttlSeconds,
          byokProviders: useByok ? byok.byokProviders : undefined,
          isByok: useByok,
          demoOnly,
          envNames: envRes.value.envNames,
          secretNames: envRes.value.secretNames,
          ...(envRes.value.envHash ? { envHash: envRes.value.envHash } : {}),
        },
      );

      if (plan.deduplicated) {
        const existingDetail = await ctx.runQuery(
          internal.sessions.internalGetSessionDetailWithCursor,
          { sessionId: String(plan.sessionId) },
        );
        if (!existingDetail) {
          return errorResponse(404, "not_found", "Session not found", false);
        }
        return jsonResponse(
          {
            ...sanitizeHttpSessionDetail(existingDetail),
            deduplicated: true,
          },
          200,
        );
      }

      const bootResult = await ctx.runAction(
        internal.sessionRunner.bootSession,
        {
          sessionId: plan.sessionId,
          candidateProviders: plan.candidateProviders,
          quickFallbackMs: plan.quickFallbackMs,
          ttlSeconds: plan.ttlSeconds,
          maxTtlSeconds: getSessionMaxTtlSeconds(),
          credentials: useByok ? byok.credentials : undefined,
          env: envRes.value.env,
          secrets: envRes.value.secrets,
        },
      );

      const detail = await ctx.runQuery(
        internal.sessions.internalGetSessionDetailWithCursor,
        { sessionId: String(plan.sessionId) },
      );

      if (bootResult.status === "ready" && detail) {
        return jsonResponse(
          {
            ...sanitizeHttpSessionDetail(detail),
            deduplicated: false,
          },
          201,
        );
      }

      const errCode =
        bootResult.failureClass === "setup"
          ? "provider_setup_error"
          : "all_providers_failed";
      const status = bootResult.failureClass === "setup" ? 422 : 503;
      return errorResponse(
        status,
        errCode,
        bootResult.errorMessage ?? "Session sandbox failed to boot",
        status === 503,
        { sessionId: String(plan.sessionId) },
      );
    } catch (err) {
      return mapConvexErrorToResponse(err, requestSecretValues);
    }
  }),
});

http.route({
  path: "/v1/sessions",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;
      if (!hasAnySessionScope(auth)) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "sessions" or "sessions:demo" scope',
          false,
        );
      }

      const url = new URL(request.url);
      const limitParam = url.searchParams.get("limit");
      let limit: number | undefined;
      if (limitParam !== null) {
        const parsed = Number(limitParam);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return errorResponse(
            400,
            "bad_request",
            "limit must be a positive number",
            false,
          );
        }
        limit = Math.floor(parsed);
      }

      const sessions = await ctx.runQuery(
        internal.sessions.internalListSessionsByApiKey,
        { apiKeyId: auth.apiKeyId, limit },
      );
      return jsonResponse({ sessions: sessions.map(sanitizeHttpDoc) }, 200);
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/sessions/",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;
      if (!hasAnySessionScope(auth)) {
        return errorResponse(
          403,
          "forbidden",
          'API key lacks "sessions" or "sessions:demo" scope',
          false,
        );
      }

      const url = new URL(request.url);
      const pathname = url.pathname;
      const byok = extractByokHeaders(request);

      const parseAfterSeq = ():
        { ok: true; value?: number } | { ok: false; response: Response } => {
        const afterSeqParam = url.searchParams.get("afterSeq");
        if (afterSeqParam === null) return { ok: true };
        const parsed = Number(afterSeqParam);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return {
            ok: false,
            response: errorResponse(
              400,
              "bad_request",
              "afterSeq must be a non-negative number",
              false,
            ),
          };
        }
        return { ok: true, value: Math.floor(parsed) };
      };

      const cmdMatch = /^\/v1\/sessions\/([^/]+)\/commands\/([^/]+)$/.exec(
        pathname,
      );
      if (cmdMatch) {
        const sessionId = safeDecodePathSegment(cmdMatch[1]);
        const commandId = safeDecodePathSegment(cmdMatch[2]);
        if (!sessionId || !commandId) {
          return errorResponse(
            400,
            "bad_request",
            "Malformed identifier",
            false,
          );
        }
        const afterSeqRes = parseAfterSeq();
        if (!afterSeqRes.ok) return afterSeqRes.response;

        const session = await ctx.runQuery(
          internal.sessions.internalGetSessionByStringId,
          { sessionId },
        );
        if (!session) {
          return errorResponse(404, "not_found", "Session not found", false);
        }
        const ownershipErr = assertSessionOwnership(auth, session);
        if (ownershipErr) return ownershipErr;

        const beforeDetail = await ctx.runQuery(
          internal.sessions.internalGetSessionCommandDetailWithCursor,
          {
            sessionId,
            commandId,
            afterSeq: afterSeqRes.value,
          },
        );
        if (!beforeDetail) {
          return errorResponse(
            404,
            "not_found",
            "Session command not found",
            false,
          );
        }

        // For stateless BYOK sessions, run an inline poll tick on GET when credentials are provided
        if (
          session.isByok &&
          session.status === "ready" &&
          session.selectedProvider &&
          (beforeDetail.command.status === "queued" ||
            beforeDetail.command.status === "running") &&
          byok.byokProviders.includes(session.selectedProvider)
        ) {
          await ctx.runAction(internal.sessionRunner.pollSessionCommand, {
            sessionId: session._id,
            commandId: beforeDetail.command._id,
            credentials: byok.credentials,
          });
          const refreshed = await ctx.runQuery(
            internal.sessions.internalGetSessionCommandDetailWithCursor,
            {
              sessionId,
              commandId,
              afterSeq: afterSeqRes.value,
            },
          );
          if (refreshed) {
            return jsonResponse(sanitizeHttpCommandDetail(refreshed), 200);
          }
        }

        return jsonResponse(sanitizeHttpCommandDetail(beforeDetail), 200);
      }

      const filesMatch = /^\/v1\/sessions\/([^/]+)\/(files|archive)$/.exec(
        pathname,
      );
      if (filesMatch) {
        const sessionId = safeDecodePathSegment(filesMatch[1]);
        const kind = filesMatch[2] === "archive" ? "archive" : "file";
        if (!sessionId) {
          return errorResponse(
            400,
            "bad_request",
            "Malformed session identifier",
            false,
          );
        }
        const targetParamName = kind === "archive" ? "dir" : "path";
        const targetPath = url.searchParams.get(targetParamName)?.trim();
        if (!targetPath) {
          return errorResponse(
            400,
            "bad_request",
            `Missing required "${targetParamName}" query parameter`,
            false,
          );
        }

        const session = await ctx.runQuery(
          internal.sessions.internalGetSessionByStringId,
          { sessionId },
        );
        if (!session) {
          return errorResponse(404, "not_found", "Session not found", false);
        }
        const accessErr = assertSessionOperationAccess(auth, session, byok);
        if (accessErr) return accessErr;

        if (session.status !== "ready") {
          return errorResponse(
            409,
            "conflict",
            `Session is "${session.status}", must be "ready" to download`,
            false,
          );
        }

        const staged = await ctx.runAction(
          internal.sessionRunner.downloadSessionBlob,
          {
            sessionId: session._id,
            kind,
            targetPath,
            credentials: session.isByok ? byok.credentials : undefined,
          },
        );

        try {
          const blob = await ctx.storage.get(staged.storageId);
          if (!blob) {
            return errorResponse(
              500,
              "internal_error",
              "Staged download blob disappeared",
              false,
            );
          }
          return new Response(blob, {
            status: 200,
            headers: {
              "Content-Type": staged.contentType,
              "Content-Length": String(staged.byteLength),
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              ...CORS_HEADERS,
            },
          });
        } finally {
          await ctx.storage.delete(staged.storageId).catch(() => {});
          await ctx
            .runMutation(internal.sessions.internalCleanupStagedRelayBlob, {
              storageId: staged.storageId,
            })
            .catch(() => {});
        }
      }

      const detailMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (detailMatch) {
        const sessionId = safeDecodePathSegment(detailMatch[1]);
        if (!sessionId) {
          return errorResponse(
            400,
            "bad_request",
            "Malformed session identifier",
            false,
          );
        }
        const afterSeqRes = parseAfterSeq();
        if (!afterSeqRes.ok) return afterSeqRes.response;

        const detail = await ctx.runQuery(
          internal.sessions.internalGetSessionDetailWithCursor,
          {
            sessionId,
            afterSeq: afterSeqRes.value,
          },
        );
        if (!detail) {
          return errorResponse(404, "not_found", "Session not found", false);
        }
        const ownershipErr = assertSessionOwnership(auth, detail.session);
        if (ownershipErr) return ownershipErr;
        return jsonResponse(sanitizeHttpSessionDetail(detail), 200);
      }

      return errorResponse(
        404,
        "not_found",
        "Unknown sessions endpoint",
        false,
      );
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/sessions/",
  method: "PUT",
  handler: httpAction(async (ctx, request) => {
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const url = new URL(request.url);
      const match = /^\/v1\/sessions\/([^/]+)\/(files|archive)$/.exec(
        url.pathname,
      );
      if (!match) {
        return errorResponse(
          404,
          "not_found",
          "Unknown sessions PUT endpoint",
          false,
        );
      }

      const sessionId = safeDecodePathSegment(match[1]);
      const kind = match[2] === "archive" ? "archive" : "file";
      if (!sessionId) {
        return errorResponse(
          400,
          "bad_request",
          "Malformed session identifier",
          false,
        );
      }

      const targetParamName = kind === "archive" ? "dir" : "path";
      const targetPath = url.searchParams.get(targetParamName)?.trim();
      if (!targetPath) {
        return errorResponse(
          400,
          "bad_request",
          `Missing required "${targetParamName}" query parameter`,
          false,
        );
      }

      const session = await ctx.runQuery(
        internal.sessions.internalGetSessionByStringId,
        { sessionId },
      );
      if (!session) {
        return errorResponse(404, "not_found", "Session not found", false);
      }

      const byok = extractByokHeaders(request);
      const accessErr = assertSessionOperationAccess(auth, session, byok);
      if (accessErr) return accessErr;

      if (session.status !== "ready") {
        return errorResponse(
          409,
          "conflict",
          `Session is "${session.status}", must be "ready" to upload`,
          false,
        );
      }

      const contentLengthHeader = request.headers.get("content-length");
      if (contentLengthHeader !== null) {
        const declaredLen = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredLen) &&
          declaredLen > MAX_SESSION_TRANSFER_BYTES
        ) {
          return errorResponse(
            413,
            "payload_too_large",
            `Payload exceeds maximum ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
            false,
          );
        }
      }

      const contentType =
        kind === "archive" ? "application/gzip" : "application/octet-stream";
      const payloadBlob = await readBoundedRequestBlob(
        request,
        MAX_SESSION_TRANSFER_BYTES,
        contentType,
      );
      if (!payloadBlob) {
        return errorResponse(
          413,
          "payload_too_large",
          `Payload exceeds maximum ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
          false,
        );
      }

      const storageId = await storeRelayBlob(ctx, payloadBlob, contentType);
      try {
        await ctx.runMutation(
          internal.sessions.internalRegisterStagedRelayBlob,
          {
            storageId,
          },
        );
        const result = await ctx.runAction(
          internal.sessionRunner.uploadSessionBlob,
          {
            sessionId: session._id,
            kind,
            targetPath,
            storageId,
            credentials: session.isByok ? byok.credentials : undefined,
          },
        );
        return jsonResponse(
          {
            ok: true,
            path: targetPath,
            ...result,
          },
          200,
        );
      } finally {
        await ctx.storage.delete(storageId).catch(() => {});
        await ctx
          .runMutation(internal.sessions.internalCleanupStagedRelayBlob, {
            storageId,
          })
          .catch(() => {});
      }
    } catch (err) {
      return mapConvexErrorToResponse(err);
    }
  }),
});

http.route({
  pathPrefix: "/v1/sessions/",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Raw request secret values, used to scrub any error response body.
    let requestSecretValues: string[] = [];
    try {
      const auth = await authenticateBearerKey(ctx, request);
      if (!auth.ok) return auth.response;

      const url = new URL(request.url);
      const pathname = url.pathname;
      const byok = extractByokHeaders(request);

      const cmdKillMatch =
        /^\/v1\/sessions\/([^/]+)\/commands\/([^/]+)\/kill$/.exec(pathname);
      if (cmdKillMatch) {
        const sessionId = safeDecodePathSegment(cmdKillMatch[1]);
        const commandId = safeDecodePathSegment(cmdKillMatch[2]);
        if (!sessionId || !commandId) {
          return errorResponse(
            400,
            "bad_request",
            "Malformed identifier",
            false,
          );
        }
        const session = await ctx.runQuery(
          internal.sessions.internalGetSessionByStringId,
          { sessionId },
        );
        if (!session) {
          return errorResponse(404, "not_found", "Session not found", false);
        }
        const accessErr = assertSessionOperationAccess(auth, session, byok);
        if (accessErr) return accessErr;

        const cmdDetail = await ctx.runQuery(
          internal.sessions.internalGetSessionCommandDetailWithCursor,
          { sessionId, commandId },
        );
        if (!cmdDetail) {
          return errorResponse(
            404,
            "not_found",
            "Session command not found",
            false,
          );
        }

        const result = await ctx.runAction(
          internal.sessionRunner.killSessionCommand,
          {
            sessionId: session._id,
            commandId: cmdDetail.command._id,
            credentials: session.isByok ? byok.credentials : undefined,
          },
        );
        return jsonResponse(
          { commandId: cmdDetail.command._id, ...result },
          200,
        );
      }

      const actionMatch =
        /^\/v1\/sessions\/([^/]+)\/(renew|close|kill|exec|commands|preview)$/.exec(
          pathname,
        );
      if (!actionMatch) {
        return errorResponse(
          404,
          "not_found",
          "Unknown sessions POST endpoint",
          false,
        );
      }

      const sessionId = safeDecodePathSegment(actionMatch[1]);
      const actionName = actionMatch[2];
      if (!sessionId) {
        return errorResponse(
          400,
          "bad_request",
          "Malformed session identifier",
          false,
        );
      }

      const session = await ctx.runQuery(
        internal.sessions.internalGetSessionByStringId,
        { sessionId },
      );
      if (!session) {
        return errorResponse(404, "not_found", "Session not found", false);
      }
      const accessErr = assertSessionOperationAccess(auth, session, byok);
      if (accessErr) return accessErr;

      if (actionName === "preview") {
        const bodyRes = await parseJsonObject(request);
        if (!bodyRes.ok) return bodyRes.response;
        const body = bodyRes.data;
        const port = parsePreviewPort(body.port);
        if (port === null) {
          return errorResponse(
            400,
            "bad_request",
            "port must be an integer from 1 to 65535",
            false,
          );
        }
        let access: PreviewAccessRequest | undefined;
        if (body.access !== undefined) {
          if (
            body.access !== "auto" &&
            body.access !== "public" &&
            body.access !== "signed"
          ) {
            return errorResponse(
              400,
              "bad_request",
              'access must be "auto", "public" or "signed"',
              false,
            );
          }
          access = body.access;
        }
        if (
          body.ttlSeconds !== undefined &&
          (typeof body.ttlSeconds !== "number" ||
            !Number.isFinite(body.ttlSeconds) ||
            body.ttlSeconds <= 0)
        ) {
          return errorResponse(
            400,
            "bad_request",
            "ttlSeconds must be a positive finite number",
            false,
          );
        }
        const preview = await ctx.runAction(
          internal.sessionRunner.internalGetSessionPreviewUrl,
          {
            sessionId: session._id,
            apiKeyId: auth.apiKeyId,
            port,
            ...(access !== undefined ? { access } : {}),
            ...(typeof body.ttlSeconds === "number"
              ? { ttlSeconds: body.ttlSeconds }
              : {}),
            ...(session.isByok && byok.credentials
              ? { credentials: byok.credentials }
              : {}),
          },
        );
        return jsonResponse(preview, 200, { "Cache-Control": "no-store" });
      }

      if (actionName === "close" || actionName === "kill") {
        const result = await ctx.runAction(
          internal.sessionRunner.closeOrKillSessionAction,
          {
            sessionId: session._id,
            mode: actionName,
            credentials: session.isByok ? byok.credentials : undefined,
          },
        );
        return jsonResponse(result, 200);
      }

      const bodyRes = await parseJsonObject(request);
      if (!bodyRes.ok) return bodyRes.response;
      const body = bodyRes.data;

      if (actionName === "renew") {
        if (
          typeof body.ttlSeconds !== "number" ||
          !Number.isFinite(body.ttlSeconds) ||
          body.ttlSeconds <= 0
        ) {
          return errorResponse(
            400,
            "bad_request",
            "ttlSeconds must be a positive finite number",
            false,
          );
        }
        const renewed = await ctx.runAction(
          internal.sessionRunner.renewSessionTtlAction,
          {
            sessionId: session._id,
            ttlSeconds: body.ttlSeconds,
            credentials: session.isByok ? byok.credentials : undefined,
          },
        );
        return jsonResponse(renewed, 200);
      }

      // exec or commands
      if (typeof body.command !== "string" || !body.command.trim()) {
        return errorResponse(
          400,
          "bad_request",
          "command must be a non-empty string",
          false,
        );
      }

      const runtimeRaw = body.runtime ?? "bash";
      if (typeof runtimeRaw !== "string" || !VALID_RUNTIMES.has(runtimeRaw)) {
        return errorResponse(
          400,
          "bad_request",
          "runtime must be one of: bash, python, node",
          false,
        );
      }

      const cwd =
        typeof body.cwd === "string" ? body.cwd.trim() || undefined : undefined;

      const envRes = await parseSessionEnvRequest(body);
      if (!envRes.ok) return envRes.response;
      requestSecretValues = Object.values(envRes.value.secrets ?? {});

      if (actionName === "exec") {
        const timeoutSeconds =
          typeof body.timeoutSeconds === "number" &&
          Number.isFinite(body.timeoutSeconds)
            ? body.timeoutSeconds
            : undefined;
        const execResult = await ctx.runAction(
          internal.sessionRunner.execInSession,
          {
            sessionId: session._id,
            command: body.command,
            runtime: runtimeRaw as "bash" | "python" | "node",
            cwd,
            timeoutSeconds,
            credentials: session.isByok ? byok.credentials : undefined,
            env: envRes.value.env,
            secrets: envRes.value.secrets,
          },
        );
        return jsonResponse(execResult, 200);
      }

      // POST /v1/sessions/:id/commands
      const idempotencyKey =
        request.headers.get("idempotency-key")?.trim() || undefined;
      const started = await ctx.runAction(
        internal.sessionRunner.startDetachedCommand,
        {
          sessionId: session._id,
          apiKeyId: auth.apiKeyId,
          idempotencyKey,
          command: body.command,
          runtime: runtimeRaw as "bash" | "python" | "node",
          cwd,
          credentials: session.isByok ? byok.credentials : undefined,
          env: envRes.value.env,
          secrets: envRes.value.secrets,
          ...(envRes.value.envHash ? { envHash: envRes.value.envHash } : {}),
        },
      );
      return jsonResponse(started, started.deduplicated ? 200 : 202);
    } catch (err) {
      return mapConvexErrorToResponse(err, requestSecretValues);
    }
  }),
});

export default http;
