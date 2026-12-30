/**
 * First-boot bootstrap for a self-hosted Kubik Convex deployment.
 *
 * 1. Loads optional `.env.selfhost` (non-empty process.env values take precedence).
 * 2. Waits for `${CONVEX_SELF_HOSTED_URL}/version` to respond 200.
 * 3. Builds `@kubik-dev/sdk` when `packages/sdk/dist` is missing (fresh clones).
 * 4. Syncs allowlisted Kubik environment variables via stdin (never argv or logs).
 * 5. Runs `convex deploy -y` and `convex run providers:seedProviders "{}"` with
 *    cloud deployment overrides cleared so `.env.local` or CI tokens cannot hijack target selection.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const CONVEX_BIN = path.join(
  REPO_ROOT,
  "node_modules",
  "convex",
  "bin",
  "main.js",
);
const TSC_BIN = path.join(
  REPO_ROOT,
  "node_modules",
  "typescript",
  "lib",
  "tsc.js",
);
const SDK_TSCONFIG = path.join(
  REPO_ROOT,
  "packages",
  "sdk",
  "tsconfig.build.json",
);
const SDK_DIST_ENTRY = path.join(
  REPO_ROOT,
  "packages",
  "sdk",
  "dist",
  "index.js",
);

/** Allowlisted Convex deployment env vars matching `convex/convex.config.ts`. */
export const SELF_HOST_ALLOWED_ENV_KEYS = [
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
  "ARCHIL_API_KEY",
  "ARCHIL_REGION",
  "BOAT_API_KEY",
  "SMOL_CLOUD_TOKEN",
  "KUBIK_DOCKER_ENABLED",
  "DOCKER_HOST",
  "KUBIK_DOCKER_IMAGE",
  "DAILY_BUDGET_CAP_USD",
  "SESSION_DAILY_BUDGET_CAP_USD",
  "SESSION_MAX_TTL_SECONDS",
  "MAX_ACTIVE_REAL_SESSIONS",
  "SENTRY_DSN",
  "SENTRY_ENVIRONMENT",
  "NEBIUS_API_KEY",
  "NEBIUS_MODEL_ID",
  "NEBIUS_FALLBACK_MODEL_ID",
  "EXPLANATION_DAILY_BUDGET_CAP_USD",
  "RETENTION_DAYS",
] as const;

export type ConvexRunner = (
  args: string[],
  opts: { env: NodeJS.ProcessEnv; input?: string; secrets?: readonly string[] },
) => void;

/** Scrubs known secret values from subprocess error text before rethrowing. */
export function scrubBootstrapOutput(
  text: string,
  secrets: readonly string[],
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

/** Parses `KEY=VALUE` lines from a dotenv file while ignoring comments and blank lines. */
export function parseEnvFile(contents: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Z0-9_]+$/.test(key)) continue;
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

/** Merges dotenv values with shell env, letting only non-empty shell values override file entries. */
export function mergeEnvPrecedence(
  fileEnv: Record<string, string>,
  shellEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...fileEnv };
  for (const [key, value] of Object.entries(shellEnv)) {
    if (typeof value === "string" && value.trim().length > 0) {
      merged[key] = value;
    } else if (!(key in merged)) {
      merged[key] = value;
    }
  }
  return merged;
}

/** Collects non-empty allowlisted env vars for deployment sync (never includes host secrets). */
export function collectSyncEnvVars(
  sourceEnv: Record<string, string | undefined>,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const key of SELF_HOST_ALLOWED_ENV_KEYS) {
    const raw = sourceEnv[key];
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    entries.push([key, trimmed]);
  }
  return entries;
}

/** Polls `${baseUrl}/version` until HTTP 200 or timeout. */
export async function waitForBackendHealth(
  baseUrl: string,
  opts: {
    maxAttempts?: number;
    delayMs?: number;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
  } = {},
): Promise<void> {
  const {
    maxAttempts = 30,
    delayMs = 1000,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = opts;
  const url = `${baseUrl.replace(/\/+$/, "")}/version`;
  let lastError = "no response";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        return;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < maxAttempts) {
      await sleepImpl(delayMs);
    }
  }
  throw new Error(
    `Self-hosted Convex backend at ${url} did not become healthy after ${maxAttempts} attempts (${lastError}).`,
  );
}

const defaultBuildSdk = (env: NodeJS.ProcessEnv): void => {
  if (fs.existsSync(SDK_DIST_ENTRY)) return;
  const result = spawnSync(process.execPath, [TSC_BIN, "-p", SDK_TSCONFIG], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `Building @kubik-dev/sdk failed with exit code ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
};

const defaultRunConvex: ConvexRunner = (args, { env, input, secrets = [] }) => {
  const result = spawnSync(process.execPath, [CONVEX_BIN, ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    encoding: "utf8",
    stdio: [input !== undefined ? "pipe" : "inherit", "pipe", "pipe"],
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const allSecrets = input ? [...secrets, input] : secrets;
    const detail = scrubBootstrapOutput(
      (result.stderr || result.stdout || "").trim(),
      allSecrets,
    );
    throw new Error(
      `convex ${args.join(" ")} failed with exit code ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
};

export async function runSelfHostBootstrap(
  opts: {
    env?: Record<string, string | undefined>;
    envFilePath?: string;
    buildSdk?: (env: NodeJS.ProcessEnv) => void;
    runConvex?: ConvexRunner;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
    log?: (msg: string) => void;
  } = {},
): Promise<{ selfHostedUrl: string; syncedKeys: string[] }> {
  const {
    env = process.env,
    envFilePath = path.join(REPO_ROOT, ".env.selfhost"),
    buildSdk = defaultBuildSdk,
    runConvex = defaultRunConvex,
    fetchImpl = fetch,
    sleepImpl,
    log = (msg) => console.log(msg),
  } = opts;

  const fileEnv = fs.existsSync(envFilePath)
    ? parseEnvFile(fs.readFileSync(envFilePath, "utf8"))
    : {};
  const mergedEnv = mergeEnvPrecedence(fileEnv, env);

  const selfHostedUrl =
    mergedEnv.CONVEX_SELF_HOSTED_URL?.trim() || "http://127.0.0.1:3210";
  const adminKey = mergedEnv.CONVEX_SELF_HOSTED_ADMIN_KEY?.trim();
  if (!adminKey) {
    throw new Error(
      "Missing CONVEX_SELF_HOSTED_ADMIN_KEY. Start the stack (`docker compose up -d`), generate a key with `docker compose exec backend ./generate_admin_key.sh`, and put it in `.env.selfhost` or your shell environment.",
    );
  }

  log(`Waiting for self-hosted Convex backend at ${selfHostedUrl}...`);
  await waitForBackendHealth(selfHostedUrl, { fetchImpl, sleepImpl });

  // Explicitly clear cloud/local Convex deployment selectors with empty strings
  // so Convex CLI cannot reload CONVEX_DEPLOYMENT from .env.local or route to
  // Convex Cloud via CONVEX_DEPLOY_KEY / CONVEX_DEPLOYMENT_TOKEN.
  const childEnv: NodeJS.ProcessEnv = {
    ...env,
    CONVEX_SELF_HOSTED_URL: selfHostedUrl,
    CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
    CONVEX_DEPLOYMENT: "",
    CONVEX_DEPLOY_KEY: "",
    CONVEX_DEPLOYMENT_TOKEN: "",
  };

  log("Ensuring @kubik-dev/sdk dist is built for Convex bundling...");
  buildSdk(childEnv);

  const varsToSync = collectSyncEnvVars(mergedEnv);
  const knownSecrets = [adminKey, ...varsToSync.map(([, value]) => value)];
  for (const [key, value] of varsToSync) {
    // Pass values strictly via stdin so secrets never appear in argv or logs.
    runConvex(["env", "set", "--force", key], {
      env: childEnv,
      input: value,
      secrets: knownSecrets,
    });
    log(`Synced Convex env var: ${key}`);
  }

  log("Deploying Convex schema and functions...");
  runConvex(["deploy", "-y"], { env: childEnv, secrets: knownSecrets });

  log("Seeding Kubik providers and default routing policy...");
  runConvex(["run", "providers:seedProviders", "{}"], {
    env: childEnv,
    secrets: knownSecrets,
  });

  log(`Bootstrap complete for ${selfHostedUrl}.`);
  return {
    selfHostedUrl,
    syncedKeys: varsToSync.map(([key]) => key),
  };
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  runSelfHostBootstrap().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
