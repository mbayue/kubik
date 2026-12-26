/**
 * First-boot bootstrap for a self-hosted Kubik Convex deployment.
 *
 * 1. Loads optional `.env.selfhost` (process.env takes precedence).
 * 2. Waits for `${CONVEX_SELF_HOSTED_URL}/version` to respond 200.
 * 3. Syncs allowlisted Kubik environment variables via stdin (never argv or logs).
 * 4. Runs `convex deploy -y` and `convex run providers:seedProviders "{}"`.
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
  opts: { env: NodeJS.ProcessEnv; input?: string },
) => void;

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

const defaultRunConvex: ConvexRunner = (args, { env, input }) => {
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
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      `convex ${args.join(" ")} failed with exit code ${result.status}${detail ? `: ${detail}` : ""}`,
    );
  }
};

export async function runSelfHostBootstrap(
  opts: {
    env?: Record<string, string | undefined>;
    envFilePath?: string;
    runConvex?: ConvexRunner;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number) => Promise<void>;
    log?: (msg: string) => void;
  } = {},
): Promise<{ selfHostedUrl: string; syncedKeys: string[] }> {
  const {
    env = process.env,
    envFilePath = path.join(REPO_ROOT, ".env.selfhost"),
    runConvex = defaultRunConvex,
    fetchImpl = fetch,
    sleepImpl,
    log = (msg) => console.log(msg),
  } = opts;

  const fileEnv = fs.existsSync(envFilePath)
    ? parseEnvFile(fs.readFileSync(envFilePath, "utf8"))
    : {};
  const mergedEnv: Record<string, string | undefined> = { ...fileEnv, ...env };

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

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    CONVEX_SELF_HOSTED_URL: selfHostedUrl,
    CONVEX_SELF_HOSTED_ADMIN_KEY: adminKey,
  };
  delete childEnv.CONVEX_DEPLOYMENT;

  const varsToSync = collectSyncEnvVars(mergedEnv);
  for (const [key, value] of varsToSync) {
    // Pass values strictly via stdin so secrets never appear in argv or logs.
    runConvex(["env", "set", "--force", key], { env: childEnv, input: value });
    log(`Synced Convex env var: ${key}`);
  }

  log("Deploying Convex schema and functions...");
  runConvex(["deploy", "-y"], { env: childEnv });

  log("Seeding Kubik providers and default routing policy...");
  runConvex(["run", "providers:seedProviders", "{}"], { env: childEnv });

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
