import {
  createKubikClient,
  type KubikClient,
  type ProviderEnv,
  type ProviderId,
  type RoutingStrategy,
  type SessionByokCredentials,
  type StandaloneRoutingPolicy,
} from "@kubik-dev/sdk";
import { isProviderConfiguredWithEnv } from "@kubik-dev/sdk/providers/catalog";
import {
  DEFAULT_KUBIK_HTTP_URL,
  PROVIDER_IDS,
  ROUTING_POLICIES,
} from "./constants.js";
import { redactSensitiveText } from "./redact.js";

/** Transport mode served by the CLI entrypoint. */
export type McpTransportMode = "stdio" | "http";

/** Kubik execution target mode. */
export type KubikMcpMode = "remote" | "standalone";

/** Environment variable map accepted by `resolveMcpConfig`. */
export type McpEnvMap = Record<string, string | undefined>;

/** Resolved runtime configuration for `@kubik-dev/mcp`. */
export interface McpRuntimeConfig {
  transport: McpTransportMode;
  host: string;
  port: number;
  allowedHosts: string[];
  allowedOrigins: string[];
  mode: KubikMcpMode;
  baseUrl: string;
  apiKey?: string;
  mcpAuthToken?: string;
  remoteByok?: SessionByokCredentials;
  standalonePolicy?: StandaloneRoutingPolicy;
  providerEnv?: ProviderEnv;
  closeOnExit: boolean;
  knownSecrets: string[];
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PROVIDER_SET = new Set<string>(PROVIDER_IDS);
const POLICY_SET = new Set<string>(ROUTING_POLICIES);

const REMOTE_BYOK_ENV_FIELDS: ReadonlyArray<
  readonly [keyof SessionByokCredentials, string, string]
> = [
  ["daytonaApiKey", "KUBIK_BYOK_DAYTONA_API_KEY", "DAYTONA_API_KEY"],
  ["blaxelApiKey", "KUBIK_BYOK_BL_API_KEY", "BL_API_KEY"],
  ["blaxelWorkspace", "KUBIK_BYOK_BL_WORKSPACE", "BL_WORKSPACE"],
  ["instaboxApiKey", "KUBIK_BYOK_INSTABOX_API_KEY", "INSTABOX_API_KEY"],
  ["boxdApiKey", "KUBIK_BYOK_BOXD_API_KEY", "BOXD_API_KEY"],
  ["boxdRegion", "KUBIK_BYOK_BOXD_REGION", "BOXD_REGION"],
  ["luxorApiKey", "KUBIK_BYOK_LUXOR_API_KEY", "LUXOR_API_KEY"],
  ["modalTokenId", "KUBIK_BYOK_MODAL_TOKEN_ID", "MODAL_TOKEN_ID"],
  ["modalTokenSecret", "KUBIK_BYOK_MODAL_TOKEN_SECRET", "MODAL_TOKEN_SECRET"],
  ["modalEnvironment", "KUBIK_BYOK_MODAL_ENVIRONMENT", "MODAL_ENVIRONMENT"],
  ["vercelToken", "KUBIK_BYOK_VERCEL_TOKEN", "VERCEL_TOKEN"],
  ["vercelTeamId", "KUBIK_BYOK_VERCEL_TEAM_ID", "VERCEL_TEAM_ID"],
  ["vercelProjectId", "KUBIK_BYOK_VERCEL_PROJECT_ID", "VERCEL_PROJECT_ID"],
  ["spritesToken", "KUBIK_BYOK_SPRITES_KEY", "SPRITES_TOKEN"],
];

/** Canonical explicit Remote BYOK environment variable names supported by `@kubik-dev/mcp`. */
export const REMOTE_BYOK_ENV_VARS: readonly string[] =
  REMOTE_BYOK_ENV_FIELDS.map(([, explicitKey]) => explicitKey);

/** Returns true when `host` refers strictly to a loopback address. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Normalize bracketed IPv6 loopback hostnames for Express / Node `listen()`. */
export function normalizeBindHost(host: string): string {
  const trimmed = host.trim();
  return trimmed === "[::1]" ? "::1" : trimmed;
}

function readTrimmed(env: McpEnvMap, key: string): string | undefined {
  const val = env[key]?.trim();
  return val ? val : undefined;
}

function parseBooleanFlag(
  raw: string | undefined,
  varName: string,
): boolean | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === "true" || lower === "1") {
    return true;
  }
  if (lower === "false" || lower === "0") {
    return false;
  }
  throw new Error(`Invalid ${varName}="${raw}". Expected "true" or "false".`);
}

function parseTransport(env: McpEnvMap): McpTransportMode {
  const raw = readTrimmed(env, "TRANSPORT");
  if (!raw) {
    return "stdio";
  }
  const lower = raw.toLowerCase();
  if (lower === "stdio" || lower === "http") {
    return lower;
  }
  throw new Error(`Invalid TRANSPORT="${raw}". Expected "stdio" or "http".`);
}

function parsePort(env: McpEnvMap): number {
  const raw = readTrimmed(env, "PORT");
  if (!raw) {
    return 3000;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid PORT="${raw}". Expected an integer 1..65535.`);
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT="${raw}". Expected an integer 1..65535.`);
  }
  return port;
}

function parseCommaList(env: McpEnvMap, key: string): string[] {
  const raw = readTrimmed(env, key);
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function validateRemoteBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(
      "Invalid KUBIK_BASE_URL/KUBIK_HTTP_URL. Expected a valid https:// URL (or http:// for loopback).",
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      "KUBIK_BASE_URL/KUBIK_HTTP_URL must not embed username or password credentials.",
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "KUBIK_BASE_URL/KUBIK_HTTP_URL must not include a query string or fragment.",
    );
  }
  const safePreview = redactSensitiveText(
    `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
  );
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
  ) {
    throw new Error(
      `Invalid KUBIK_BASE_URL/KUBIK_HTTP_URL "${safePreview}". Non-loopback deployments must use https://.`,
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

function collectProviderEnv(env: McpEnvMap): ProviderEnv {
  const out: ProviderEnv = {};
  for (const key of [
    "DAYTONA_API_KEY",
    "BL_API_KEY",
    "BL_WORKSPACE",
    "BL_REGION",
    "INSTABOX_API_KEY",
    "BOXD_API_KEY",
    "BOXD_REGION",
    "LUXOR_API_KEY",
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
    "MODAL_ENVIRONMENT",
    "VERCEL_TOKEN",
    "VERCEL_TEAM_ID",
    "VERCEL_PROJECT_ID",
    "SPRITES_TOKEN",
  ] as const) {
    const val = readTrimmed(env, key);
    if (val !== undefined) out[key] = val;
  }
  if (isProviderConfiguredWithEnv("docker", undefined, env)) {
    out.KUBIK_DOCKER_ENABLED = readTrimmed(env, "KUBIK_DOCKER_ENABLED");
    out.DOCKER_HOST = readTrimmed(env, "DOCKER_HOST");
    out.KUBIK_DOCKER_IMAGE = readTrimmed(env, "KUBIK_DOCKER_IMAGE");
  }
  return out;
}

function resolveRemoteByok(env: McpEnvMap): SessionByokCredentials | undefined {
  const allowAmbientFallback =
    parseBooleanFlag(
      readTrimmed(env, "KUBIK_REMOTE_BYOK"),
      "KUBIK_REMOTE_BYOK",
    ) === true;

  const pick = (explicitKey: string, ambientKey: string): string | undefined =>
    readTrimmed(env, explicitKey) ??
    (allowAmbientFallback ? readTrimmed(env, ambientKey) : undefined);

  const byok: SessionByokCredentials = {};
  for (const [field, explicitKey, ambientKey] of REMOTE_BYOK_ENV_FIELDS) {
    const val = pick(explicitKey, ambientKey);
    if (val !== undefined) {
      byok[field] = val;
    }
  }

  if (Boolean(byok.blaxelApiKey) !== Boolean(byok.blaxelWorkspace)) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_BL_API_KEY/BL_API_KEY and KUBIK_BYOK_BL_WORKSPACE/BL_WORKSPACE"
      : "KUBIK_BYOK_BL_API_KEY and KUBIK_BYOK_BL_WORKSPACE";
    throw new Error(
      `Incomplete Blaxel Remote BYOK configuration: ${vars} must be set together.`,
    );
  }
  if (byok.boxdRegion && !byok.boxdApiKey) {
    const keyVar = allowAmbientFallback
      ? "KUBIK_BYOK_BOXD_API_KEY (or BOXD_API_KEY)"
      : "KUBIK_BYOK_BOXD_API_KEY";
    throw new Error(
      `Incomplete Boxd Remote BYOK configuration: ${keyVar} is required when Boxd region is set.`,
    );
  }
  if (Boolean(byok.modalTokenId) !== Boolean(byok.modalTokenSecret)) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_MODAL_TOKEN_ID/MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET/MODAL_TOKEN_SECRET"
      : "KUBIK_BYOK_MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET";
    throw new Error(
      `Incomplete Modal Remote BYOK configuration: ${vars} must be set together.`,
    );
  }
  if (byok.modalEnvironment && !byok.modalTokenId) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_MODAL_TOKEN_ID (or MODAL_TOKEN_ID) and KUBIK_BYOK_MODAL_TOKEN_SECRET (or MODAL_TOKEN_SECRET)"
      : "KUBIK_BYOK_MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET";
    throw new Error(
      `Incomplete Modal Remote BYOK configuration: ${vars} are required when Modal environment is set.`,
    );
  }
  const vercelFields = [
    byok.vercelToken,
    byok.vercelTeamId,
    byok.vercelProjectId,
  ];
  if (vercelFields.some(Boolean) && !vercelFields.every(Boolean)) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_VERCEL_TOKEN/VERCEL_TOKEN, KUBIK_BYOK_VERCEL_TEAM_ID/VERCEL_TEAM_ID and KUBIK_BYOK_VERCEL_PROJECT_ID/VERCEL_PROJECT_ID"
      : "KUBIK_BYOK_VERCEL_TOKEN, KUBIK_BYOK_VERCEL_TEAM_ID and KUBIK_BYOK_VERCEL_PROJECT_ID";
    throw new Error(
      `Incomplete Vercel Remote BYOK configuration: ${vars} must be set together.`,
    );
  }

  return Object.keys(byok).length > 0 ? byok : undefined;
}

function resolveStandalonePolicy(
  env: McpEnvMap,
): StandaloneRoutingPolicy | undefined {
  const rawPolicy = readTrimmed(env, "KUBIK_ROUTING_POLICY");
  let strategy: RoutingStrategy | undefined;
  if (rawPolicy) {
    if (!POLICY_SET.has(rawPolicy)) {
      throw new Error(
        `Invalid KUBIK_ROUTING_POLICY="${rawPolicy}". Expected one of: ${ROUTING_POLICIES.join(", ")}.`,
      );
    }
    strategy = rawPolicy as RoutingStrategy;
  }

  const rawChain = readTrimmed(env, "KUBIK_ROUTING_CHAIN");
  let chain: ProviderId[] | undefined;
  if (rawChain) {
    const unique = new Set<ProviderId>();
    for (const part of rawChain.split(",")) {
      const candidate = part.trim();
      if (!candidate) {
        continue;
      }
      if (!PROVIDER_SET.has(candidate)) {
        throw new Error(
          `Invalid Provider "${candidate}" in KUBIK_ROUTING_CHAIN. Expected one of: ${PROVIDER_IDS.join(", ")}.`,
        );
      }
      unique.add(candidate as ProviderId);
    }
    if (unique.size === 0) {
      throw new Error(
        "KUBIK_ROUTING_CHAIN must include at least one valid Provider ID.",
      );
    }
    chain = [...unique];
  }

  const rawFallbackMs = readTrimmed(env, "KUBIK_QUICK_FALLBACK_MS");
  let quickFallbackMs: number | undefined;
  if (rawFallbackMs) {
    if (!/^\d+$/.test(rawFallbackMs)) {
      throw new Error(
        `Invalid KUBIK_QUICK_FALLBACK_MS="${rawFallbackMs}". Expected a positive integer.`,
      );
    }
    const parsed = Number.parseInt(rawFallbackMs, 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(
        `Invalid KUBIK_QUICK_FALLBACK_MS="${rawFallbackMs}". Expected a positive integer.`,
      );
    }
    quickFallbackMs = parsed;
  }

  if (
    strategy === undefined &&
    chain === undefined &&
    quickFallbackMs === undefined
  ) {
    return undefined;
  }

  return {
    ...(strategy !== undefined ? { strategy } : {}),
    ...(chain !== undefined ? { chain } : {}),
    ...(quickFallbackMs !== undefined ? { quickFallbackMs } : {}),
  };
}

/** Collect known runtime credential secrets from env for stderr/response redaction. */
export function collectKnownSecrets(env: McpEnvMap = process.env): string[] {
  const keys = [
    "KUBIK_API_KEY",
    "MCP_AUTH_TOKEN",
    "DAYTONA_API_KEY",
    "BL_API_KEY",
    "INSTABOX_API_KEY",
    "BOXD_API_KEY",
    "LUXOR_API_KEY",
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
    "VERCEL_TOKEN",
    "SPRITES_TOKEN",
    "KUBIK_BYOK_DAYTONA_API_KEY",
    "KUBIK_BYOK_BL_API_KEY",
    "KUBIK_BYOK_INSTABOX_API_KEY",
    "KUBIK_BYOK_BOXD_API_KEY",
    "KUBIK_BYOK_LUXOR_API_KEY",
    "KUBIK_BYOK_MODAL_TOKEN_ID",
    "KUBIK_BYOK_MODAL_TOKEN_SECRET",
    "KUBIK_BYOK_VERCEL_TOKEN",
    "KUBIK_BYOK_SPRITES_KEY",
  ];
  const secrets: string[] = [];
  for (const key of keys) {
    const val = readTrimmed(env, key);
    if (val) {
      secrets.push(val);
    }
  }
  return secrets;
}

/**
 * Resolve and validate runtime configuration from environment variables.
 * Supports Hosted Kubik (`https://api.kubik.my.id`), Self-Hosted Kubik (`KUBIK_BASE_URL`),
 * and Standalone direct Provider execution.
 */
export function resolveMcpConfig(
  env: McpEnvMap = process.env,
): McpRuntimeConfig {
  const transport = parseTransport(env);
  const rawHost = readTrimmed(env, "HOST") ?? "127.0.0.1";
  const host = normalizeBindHost(rawHost);
  const port = parsePort(env);
  const allowedHosts = parseCommaList(env, "ALLOWED_HOSTS");
  const allowedOrigins = parseCommaList(env, "ALLOWED_ORIGINS");

  const apiKey = readTrimmed(env, "KUBIK_API_KEY");
  const mcpAuthToken = readTrimmed(env, "MCP_AUTH_TOKEN");
  const standaloneConfigured = PROVIDER_IDS.some((id) =>
    isProviderConfiguredWithEnv(id, undefined, env),
  );

  const explicitMode = readTrimmed(env, "KUBIK_MODE")?.toLowerCase();
  let mode: KubikMcpMode;
  if (explicitMode !== undefined) {
    if (explicitMode !== "remote" && explicitMode !== "standalone") {
      throw new Error(
        `Invalid KUBIK_MODE="${explicitMode}". Expected "remote" or "standalone".`,
      );
    }
    mode = explicitMode;
  } else if (apiKey || (transport === "http" && !standaloneConfigured)) {
    mode = "remote";
  } else {
    mode = "standalone";
  }

  const rawBaseUrl =
    readTrimmed(env, "KUBIK_BASE_URL") ??
    readTrimmed(env, "KUBIK_HTTP_URL") ??
    DEFAULT_KUBIK_HTTP_URL;
  const baseUrl =
    mode === "remote" ? validateRemoteBaseUrl(rawBaseUrl) : rawBaseUrl;

  if (mode === "remote" && transport === "stdio" && !apiKey) {
    throw new Error(
      `KUBIK_API_KEY is required in remote stdio mode (target: ${baseUrl}). Set KUBIK_API_KEY for Hosted Kubik or your Self-Hosted Kubik instance (with KUBIK_BASE_URL), or omit KUBIK_MODE / set KUBIK_MODE=standalone to use direct Provider keys.`,
    );
  }

  if (mode === "remote" && mcpAuthToken && !apiKey) {
    throw new Error(
      "KUBIK_API_KEY is required when MCP_AUTH_TOKEN is set in remote mode.",
    );
  }

  if (transport === "http" && !isLoopbackHost(host)) {
    if (allowedHosts.length === 0) {
      throw new Error(
        `ALLOWED_HOSTS is required when binding HTTP transport to non-loopback host "${host}" (for example ALLOWED_HOSTS=mcp.example.com).`,
      );
    }
    if (mode === "standalone" && !mcpAuthToken) {
      throw new Error(
        `MCP_AUTH_TOKEN is required when exposing standalone mode over non-loopback HTTP host "${host}".`,
      );
    }
  }

  const remoteByok = mode === "remote" ? resolveRemoteByok(env) : undefined;
  const standalonePolicy = resolveStandalonePolicy(env);

  const explicitClose = parseBooleanFlag(
    readTrimmed(env, "KUBIK_CLOSE_ON_EXIT"),
    "KUBIK_CLOSE_ON_EXIT",
  );
  const closeOnExit = explicitClose ?? mode === "standalone";

  return {
    transport,
    host,
    port,
    allowedHosts,
    allowedOrigins,
    mode,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(mcpAuthToken ? { mcpAuthToken } : {}),
    ...(remoteByok ? { remoteByok } : {}),
    ...(standalonePolicy ? { standalonePolicy } : {}),
    ...(mode === "standalone" ? { providerEnv: collectProviderEnv(env) } : {}),
    closeOnExit,
    knownSecrets: collectKnownSecrets(env),
  };
}

/**
 * Instantiate the configured shared `KubikClient`, or `null` when Remote HTTP
 * operates in multi-tenant passthrough mode (clients built per Bearer token).
 */
export function createConfiguredKubikClient(
  config: McpRuntimeConfig,
): KubikClient | null {
  if (config.mode === "standalone") {
    return createKubikClient({
      env: config.providerEnv,
      policy: config.standalonePolicy,
    });
  }
  if (!config.apiKey) {
    return null;
  }
  return createKubikClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
  });
}
