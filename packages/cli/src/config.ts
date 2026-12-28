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
import { CliError } from "./errors.js";
import { redactSensitiveText } from "./redact.js";

/** Kubik execution target mode selected by the CLI. */
export type KubikCliMode = "remote" | "standalone";

/** Environment variable map accepted by `resolveCliConfig`. */
export type CliEnvMap = Record<string, string | undefined>;

/** CLI flag overrides applied on top of environment variables. */
export interface CliConfigOverrides {
  mode?: KubikCliMode;
  baseUrl?: string;
}

/** Resolved, validated runtime configuration for `@kubik-dev/cli`. */
export interface CliRuntimeConfig {
  mode: KubikCliMode;
  baseUrl: string;
  apiKey?: string;
  remoteByok?: SessionByokCredentials;
  standalonePolicy?: StandaloneRoutingPolicy;
  defaultTimeoutSeconds?: number;
  providerEnv: ProviderEnv;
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

/** Canonical explicit Remote BYOK environment variable names supported by the CLI. */
export const REMOTE_BYOK_ENV_VARS: readonly string[] =
  REMOTE_BYOK_ENV_FIELDS.map(([, explicitKey]) => explicitKey);

const PROVIDER_ENV_KEYS: ReadonlyArray<keyof ProviderEnv> = [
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
];

/** Returns true when `host` refers strictly to a loopback address. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function readTrimmed(env: CliEnvMap, key: string): string | undefined {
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
  throw new CliError(
    "bad_request",
    `Invalid ${varName}="${raw}". Expected "true" or "false".`,
    {
      hint: `Set ${varName}=true or ${varName}=false (or 1/0), or unset it.`,
    },
  );
}

function parsePositiveIntegerEnv(
  raw: string | undefined,
  varName: string,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new CliError(
      "bad_request",
      `Invalid ${varName}="${raw}". Expected a positive integer.`,
      {
        hint: `Pass a whole number greater than or equal to 1 for ${varName}.`,
      },
    );
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new CliError(
      "bad_request",
      `Invalid ${varName}="${raw}". Expected a positive integer.`,
      {
        hint: `Pass a whole number greater than or equal to 1 for ${varName}.`,
      },
    );
  }
  return parsed;
}

function validateRemoteBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new CliError(
      "untrusted_host",
      "Invalid KUBIK_BASE_URL/KUBIK_HTTP_URL. Expected a valid https:// URL (or http:// for loopback).",
      { hint: "Set KUBIK_BASE_URL to a valid absolute URL." },
    );
  }
  if (parsed.username || parsed.password) {
    throw new CliError(
      "untrusted_host",
      "KUBIK_BASE_URL/KUBIK_HTTP_URL must not embed username or password credentials.",
      {
        hint: "Remove userinfo from KUBIK_BASE_URL; authenticate with KUBIK_API_KEY instead.",
      },
    );
  }
  if (parsed.search || parsed.hash) {
    throw new CliError(
      "untrusted_host",
      "KUBIK_BASE_URL/KUBIK_HTTP_URL must not include a query string or fragment.",
      { hint: "Pass a clean origin or base path without ?query or #fragment." },
    );
  }
  const safePreview = redactSensitiveText(
    `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
  );
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
  ) {
    throw new CliError(
      "untrusted_host",
      `Invalid KUBIK_BASE_URL/KUBIK_HTTP_URL "${safePreview}". Non-loopback deployments must use https://.`,
      {
        hint: "Use https:// for remote hosts, or http://127.0.0.1 / http://localhost for local development.",
      },
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

function resolveRemoteByok(env: CliEnvMap): SessionByokCredentials | undefined {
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
    throw new CliError(
      "bad_request",
      `Incomplete Blaxel Remote BYOK configuration: ${vars} must be set together.`,
      { hint: `Set both ${vars} or unset the partial pair.` },
    );
  }
  if (byok.boxdRegion && !byok.boxdApiKey) {
    const keyVar = allowAmbientFallback
      ? "KUBIK_BYOK_BOXD_API_KEY (or BOXD_API_KEY)"
      : "KUBIK_BYOK_BOXD_API_KEY";
    throw new CliError(
      "bad_request",
      `Incomplete Boxd Remote BYOK configuration: ${keyVar} is required when Boxd region is set.`,
      { hint: `Set ${keyVar} alongside KUBIK_BYOK_BOXD_REGION.` },
    );
  }
  if (Boolean(byok.modalTokenId) !== Boolean(byok.modalTokenSecret)) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_MODAL_TOKEN_ID/MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET/MODAL_TOKEN_SECRET"
      : "KUBIK_BYOK_MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET";
    throw new CliError(
      "bad_request",
      `Incomplete Modal Remote BYOK configuration: ${vars} must be set together.`,
      { hint: `Set both ${vars} or unset the partial pair.` },
    );
  }
  if (byok.modalEnvironment && !byok.modalTokenId) {
    const vars = allowAmbientFallback
      ? "KUBIK_BYOK_MODAL_TOKEN_ID (or MODAL_TOKEN_ID) and KUBIK_BYOK_MODAL_TOKEN_SECRET (or MODAL_TOKEN_SECRET)"
      : "KUBIK_BYOK_MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET";
    throw new CliError(
      "bad_request",
      `Incomplete Modal Remote BYOK configuration: ${vars} are required when Modal environment is set.`,
      { hint: `Set ${vars} alongside KUBIK_BYOK_MODAL_ENVIRONMENT.` },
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
    throw new CliError(
      "bad_request",
      `Incomplete Vercel Remote BYOK configuration: ${vars} must be set together.`,
      { hint: `Set all of ${vars}, or unset them all.` },
    );
  }

  return Object.keys(byok).length > 0 ? byok : undefined;
}

function resolveStandalonePolicy(
  env: CliEnvMap,
): StandaloneRoutingPolicy | undefined {
  const rawPolicy = readTrimmed(env, "KUBIK_ROUTING_POLICY");
  let strategy: RoutingStrategy | undefined;
  if (rawPolicy) {
    if (!POLICY_SET.has(rawPolicy)) {
      throw new CliError(
        "bad_request",
        `Invalid KUBIK_ROUTING_POLICY="${rawPolicy}". Expected one of: ${ROUTING_POLICIES.join(", ")}.`,
        { hint: `Choose one of: ${ROUTING_POLICIES.join(", ")}.` },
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
        throw new CliError(
          "bad_request",
          `Invalid Provider "${candidate}" in KUBIK_ROUTING_CHAIN. Expected one of: ${PROVIDER_IDS.join(", ")}.`,
          {
            hint: `Use comma-separated Provider IDs: ${PROVIDER_IDS.join(", ")}.`,
          },
        );
      }
      unique.add(candidate as ProviderId);
    }
    if (unique.size === 0) {
      throw new CliError(
        "bad_request",
        "KUBIK_ROUTING_CHAIN must include at least one valid Provider ID.",
        {
          hint: `Use comma-separated Provider IDs: ${PROVIDER_IDS.join(", ")}.`,
        },
      );
    }
    chain = [...unique];
  }

  const quickFallbackMs = parsePositiveIntegerEnv(
    readTrimmed(env, "KUBIK_QUICK_FALLBACK_MS"),
    "KUBIK_QUICK_FALLBACK_MS",
  );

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

function collectProviderEnv(env: CliEnvMap, mode: KubikCliMode): ProviderEnv {
  const out: ProviderEnv = {};
  for (const key of PROVIDER_ENV_KEYS) {
    const val = readTrimmed(env, key);
    if (val !== undefined) {
      out[key] = val;
    }
  }
  if (
    mode === "standalone" &&
    isProviderConfiguredWithEnv("docker", undefined, env)
  ) {
    out.KUBIK_DOCKER_ENABLED = readTrimmed(env, "KUBIK_DOCKER_ENABLED");
    out.DOCKER_HOST = readTrimmed(env, "DOCKER_HOST");
    out.KUBIK_DOCKER_IMAGE = readTrimmed(env, "KUBIK_DOCKER_IMAGE");
  }
  return out;
}

/** Collect known runtime credential secrets from env for stderr/response redaction. */
export function collectKnownSecrets(env: CliEnvMap = process.env): string[] {
  const keys = [
    "KUBIK_API_KEY",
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
 * Resolve and validate CLI configuration from environment variables and CLI flag overrides.
 * Supports Remote mode (Hosted or Self-Hosted Kubik) and Standalone direct Provider execution.
 */
export function resolveCliConfig(
  env: CliEnvMap = process.env,
  overrides: CliConfigOverrides = {},
): CliRuntimeConfig {
  const apiKey = readTrimmed(env, "KUBIK_API_KEY");
  const explicitBaseUrl =
    readTrimmed(env, "KUBIK_BASE_URL") ?? readTrimmed(env, "KUBIK_HTTP_URL");
  const standaloneConfigured = PROVIDER_IDS.some((id) =>
    isProviderConfiguredWithEnv(id, undefined, env),
  );

  const rawExplicitMode =
    overrides.mode ?? readTrimmed(env, "KUBIK_MODE")?.toLowerCase();
  let mode: KubikCliMode;
  if (rawExplicitMode !== undefined) {
    if (rawExplicitMode !== "remote" && rawExplicitMode !== "standalone") {
      throw new CliError(
        "bad_request",
        `Invalid KUBIK_MODE="${rawExplicitMode}". Expected "remote" or "standalone".`,
        {
          hint: "Set KUBIK_MODE=remote, KUBIK_MODE=standalone, or pass --mode.",
        },
      );
    }
    mode = rawExplicitMode;
  } else if (apiKey || explicitBaseUrl) {
    mode = "remote";
  } else if (standaloneConfigured) {
    mode = "standalone";
  } else {
    throw new CliError(
      "no_credentials",
      "No Kubik credentials are configured for Remote or Standalone mode.",
      {
        hint: "Set KUBIK_API_KEY for Remote mode. For Standalone mode, set Provider keys or KUBIK_DOCKER_ENABLED=1 for a local container (not a VM) sharing the host kernel.",
      },
    );
  }

  if (mode === "remote" && !apiKey) {
    throw new CliError(
      "no_credentials",
      "KUBIK_API_KEY is required in Remote mode.",
      {
        hint: "Set KUBIK_API_KEY for Hosted Kubik or your Self-Hosted Kubik instance, or set KUBIK_MODE=standalone with direct Provider keys.",
      },
    );
  }

  if (mode === "standalone" && !standaloneConfigured) {
    throw new CliError(
      "no_credentials",
      "No Provider is configured for Standalone mode.",
      {
        hint: "Set DAYTONA_API_KEY, INSTABOX_API_KEY, BOXD_API_KEY, LUXOR_API_KEY, BL_API_KEY with BL_WORKSPACE, MODAL_TOKEN_ID with MODAL_TOKEN_SECRET, VERCEL_TOKEN with VERCEL_TEAM_ID and VERCEL_PROJECT_ID, SPRITES_TOKEN, or KUBIK_DOCKER_ENABLED=1 for a local container (not a VM) sharing the host kernel.",
      },
    );
  }

  const rawBaseUrl =
    overrides.baseUrl?.trim() || explicitBaseUrl || DEFAULT_KUBIK_HTTP_URL;
  const baseUrl =
    mode === "remote" ? validateRemoteBaseUrl(rawBaseUrl) : rawBaseUrl;

  const remoteByok = mode === "remote" ? resolveRemoteByok(env) : undefined;
  const standalonePolicy =
    mode === "standalone" ? resolveStandalonePolicy(env) : undefined;
  const defaultTimeoutSeconds = parsePositiveIntegerEnv(
    readTrimmed(env, "KUBIK_DEFAULT_TIMEOUT_SECONDS"),
    "KUBIK_DEFAULT_TIMEOUT_SECONDS",
  );

  return {
    mode,
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(remoteByok ? { remoteByok } : {}),
    ...(standalonePolicy ? { standalonePolicy } : {}),
    ...(defaultTimeoutSeconds !== undefined ? { defaultTimeoutSeconds } : {}),
    providerEnv: collectProviderEnv(env, mode),
    knownSecrets: collectKnownSecrets(env),
  };
}

/** Instantiate the configured `KubikClient` for Remote or Standalone execution. */
export function createCliClient(config: CliRuntimeConfig): KubikClient {
  if (config.mode === "standalone") {
    return createKubikClient({
      env: config.providerEnv,
      ...(config.standalonePolicy ? { policy: config.standalonePolicy } : {}),
    });
  }
  if (!config.apiKey) {
    throw new CliError(
      "no_credentials",
      "KUBIK_API_KEY is required in Remote mode.",
      {
        hint: "Set KUBIK_API_KEY in the environment before running Remote commands.",
      },
    );
  }
  return createKubikClient({
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
  });
}
