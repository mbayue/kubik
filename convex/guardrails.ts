import { PROVIDER_CATALOG_BY_ID } from "@kubik-dev/sdk/providers/catalog";
import { DAY, HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { ConvexError, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import {
  env,
  internalMutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  microUsdToUsd,
  runBudgetCountKey,
  runBudgetSpendKey,
  shardedCounter,
  usdToMicroUsd,
} from "./counters";
import type { ProviderId } from "./providers/adapter";
import {
  budgetStatusValidator,
  sessionBudgetStatusValidator,
} from "./validators";

export const DEFAULT_TIMEOUT_SECONDS = 30;
export const MIN_TIMEOUT_SECONDS = 5;
export const MAX_TIMEOUT_SECONDS = 60;
export const DEFAULT_DAILY_BUDGET_CAP_USD = 2.0;

export const SESSION_DEFAULT_TTL_SECONDS = 3600;
export const SESSION_MIN_TTL_SECONDS = 60;
export const DEFAULT_SESSION_MAX_TTL_SECONDS = 14_400;
export const HARD_SESSION_MAX_TTL_SECONDS = 86_400;
export const DEFAULT_MAX_ACTIVE_REAL_SESSIONS = 6;
export const HARD_MAX_ACTIVE_REAL_SESSIONS = 50;
/** Active real Session slots that UI demo Sessions can never take. */
export const RESERVED_OPERATOR_SESSION_SLOTS = 1;
export const MAX_ACTIVE_DEMO_SESSIONS = 3;
export const DEFAULT_DEMO_SESSION_DAILY_BUDGET_CAP_USD = 2.0;
export const DEFAULT_SESSION_DAILY_BUDGET_CAP_USD = 5.0;
export const API_KEY_REAL_RUNS_PER_MINUTE = 10;
export const VISITOR_REAL_RUNS_PER_MINUTE = 5;
export const VISITOR_REAL_RUNS_PER_DAY = 30;
export const GLOBAL_REAL_RUNS_PER_MINUTE = 60;
export const GLOBAL_REAL_RUNS_PER_DAY = 2_000;
export const BYOK_RUNS_PER_KEY_PER_MINUTE = 30;
export const BYOK_RUNS_GLOBAL_PER_MINUTE = 180;
export const BYOK_SESSIONS_PER_KEY_PER_MINUTE = 20;
export const BYOK_SESSIONS_GLOBAL_PER_MINUTE = 120;
export const REAL_SESSIONS_PER_SCOPE_PER_MINUTE = 3;
export const GLOBAL_REAL_SESSIONS_PER_MINUTE = 6;
export const DEMO_SESSIONS_PER_VISITOR_PER_MINUTE = 2;
export const DEMO_SESSIONS_PER_VISITOR_PER_DAY = 3;
export const GLOBAL_DEMO_SESSIONS_PER_DAY = 100;
/** Rate-limit key for website Runs and Races that carry no workspace owner. */
export const SHARED_UI_RATE_KEY = "shared:ui";
/** Rate-limit key for UI demo Sessions that carry no workspace owner. */
export const SHARED_UI_DEMO_RATE_KEY = "shared:ui:demo";
export const DEFAULT_EXPLANATION_DAILY_BUDGET_CAP_USD = 2.0;
export const EXPLANATIONS_PER_OWNER_PER_HOUR = 10;
export const EXPLANATIONS_PER_OWNER_PER_DAY = 30;
export const GLOBAL_EXPLANATIONS_PER_DAY = 2_000;
export const MAX_CONCURRENT_SESSION_COMMANDS = 4;
export const MAX_FOREGROUND_EXEC_SECONDS = 300;
export const MAX_SESSION_TRANSFER_BYTES = 25 * 1024 * 1024;

export function getSessionMaxTtlSeconds(): number {
  const raw = env.SESSION_MAX_TTL_SECONDS?.trim();
  if (!raw) return DEFAULT_SESSION_MAX_TTL_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < SESSION_MIN_TTL_SECONDS) {
    return DEFAULT_SESSION_MAX_TTL_SECONDS;
  }
  return Math.min(HARD_SESSION_MAX_TTL_SECONDS, Math.round(parsed));
}

export function clampSessionTtlSeconds(ttlSeconds?: number): number {
  const maxTtl = getSessionMaxTtlSeconds();
  if (ttlSeconds === undefined || !Number.isFinite(ttlSeconds)) {
    return Math.min(SESSION_DEFAULT_TTL_SECONDS, maxTtl);
  }
  return Math.min(
    Math.max(Math.round(ttlSeconds), SESSION_MIN_TTL_SECONDS),
    maxTtl,
  );
}

export function getMaxActiveRealSessions(): number {
  const raw = env.MAX_ACTIVE_REAL_SESSIONS?.trim();
  if (!raw) return DEFAULT_MAX_ACTIVE_REAL_SESSIONS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_MAX_ACTIVE_REAL_SESSIONS;
  }
  return Math.min(HARD_MAX_ACTIVE_REAL_SESSIONS, Math.floor(parsed));
}

/**
 * Per-visitor rate-limit key for website Runs and Races: the zero-login
 * workspace owner (ADR 0006), or the shared UI bucket when there is none.
 */
export function uiRunRateKey(ownerId: string | null | undefined): string {
  return ownerId ?? SHARED_UI_RATE_KEY;
}

/** Per-visitor rate-limit key for UI demo Sessions. */
export function demoSessionRateKey(ownerId: string | null | undefined): string {
  return ownerId ?? SHARED_UI_DEMO_RATE_KEY;
}

/**
 * Rate-limit key for a real Session: its API key, else the visitor's demo
 * bucket for UI demo Sessions, else the visitor's website bucket.
 */
export function sessionRateScopeKey(args: {
  apiKeyId: string | null | undefined;
  isDemoUi: boolean;
  ownerId: string | null | undefined;
}): string {
  if (args.apiKeyId) return `sdk:${args.apiKeyId}`;
  return args.isDemoUi
    ? demoSessionRateKey(args.ownerId)
    : uiRunRateKey(args.ownerId);
}

/**
 * Parses a USD daily cap env var where `0` disables the cap (unlimited),
 * negative/invalid values fall back to `fallback`, and positive sub-cent values
 * clamp up to `$0.01` so they never round down to `0` (unlimited).
 */
function parseDailyBudgetCapUsd(
  raw: string | undefined,
  fallback: number,
): number {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  if (parsed === 0) return 0;
  const rounded = Number(parsed.toFixed(2));
  return rounded > 0 ? rounded : 0.01;
}

/** Evaluates a single-row daily USD ledger against the currently configured cap. */
function evaluateDailyLedgerCap(
  configuredCapUsd: number,
  doc:
    { spentUsd: number; capUsd: number; tripped: boolean } | null | undefined,
): { effectiveCap: number; tripped: boolean } {
  if (configuredCapUsd === 0) {
    return { effectiveCap: 0, tripped: false };
  }
  if (!doc) {
    return { effectiveCap: configuredCapUsd, tripped: false };
  }
  const tripped =
    doc.capUsd === configuredCapUsd
      ? doc.tripped || doc.spentUsd >= configuredCapUsd
      : doc.spentUsd >= configuredCapUsd;
  return { effectiveCap: configuredCapUsd, tripped };
}

export function getDemoSessionDailyBudgetCapUsd(): number {
  const sessionCap = getSessionDailyBudgetCapUsd();
  if (sessionCap === 0) return 0;
  return Math.min(DEFAULT_DEMO_SESSION_DAILY_BUDGET_CAP_USD, sessionCap);
}

export function getSessionDailyBudgetCapUsd(): number {
  return parseDailyBudgetCapUsd(
    env.SESSION_DAILY_BUDGET_CAP_USD,
    DEFAULT_SESSION_DAILY_BUDGET_CAP_USD,
  );
}

export function clampTimeoutSeconds(timeoutSeconds?: number): number {
  if (timeoutSeconds === undefined || !Number.isFinite(timeoutSeconds)) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return Math.min(
    Math.max(Math.round(timeoutSeconds), MIN_TIMEOUT_SECONDS),
    MAX_TIMEOUT_SECONDS,
  );
}

export function getDailyBudgetCapUsd(): number {
  return parseDailyBudgetCapUsd(
    env.DAILY_BUDGET_CAP_USD,
    DEFAULT_DAILY_BUDGET_CAP_USD,
  );
}

export function getExplanationDailyBudgetCapUsd(): number {
  return parseDailyBudgetCapUsd(
    env.EXPLANATION_DAILY_BUDGET_CAP_USD,
    DEFAULT_EXPLANATION_DAILY_BUDGET_CAP_USD,
  );
}

export function getUtcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function msUntilNextUtcDay(nowMs: number): number {
  const nextMidnight = Date.UTC(
    new Date(nowMs).getUTCFullYear(),
    new Date(nowMs).getUTCMonth(),
    new Date(nowMs).getUTCDate() + 1,
  );
  return Math.max(1_000, nextMidnight - nowMs);
}

export function isRealProvider(providerId: ProviderId): boolean {
  return PROVIDER_CATALOG_BY_ID.get(providerId)?.kind === "real";
}

export const rateLimiter = new RateLimiter(components.rateLimiter, {
  // Session Preview URLs, keyed by SDK API key or UI owner.
  sessionPreviewPerCallerPerMinute: {
    kind: "fixed window",
    rate: 20,
    period: MINUTE,
    start: 0,
  },
  // SDK Runs and Races, keyed `sdk:<apiKeyId>`.
  realRunsPerMinute: {
    kind: "token bucket",
    rate: API_KEY_REAL_RUNS_PER_MINUTE,
    period: MINUTE,
    capacity: API_KEY_REAL_RUNS_PER_MINUTE,
  },
  realRunsPerDay: {
    kind: "fixed window",
    rate: 200,
    period: DAY,
    start: 0,
  },
  // Website Runs and Races, keyed per visitor (`uiRunRateKey`).
  visitorRealRunsPerMinute: {
    kind: "token bucket",
    rate: VISITOR_REAL_RUNS_PER_MINUTE,
    period: MINUTE,
    capacity: VISITOR_REAL_RUNS_PER_MINUTE,
  },
  visitorRealRunsPerDay: {
    kind: "fixed window",
    rate: VISITOR_REAL_RUNS_PER_DAY,
    period: DAY,
    start: 0,
  },
  globalRealRunsPerMinute: {
    kind: "token bucket",
    rate: GLOBAL_REAL_RUNS_PER_MINUTE,
    period: MINUTE,
    capacity: GLOBAL_REAL_RUNS_PER_MINUTE,
    shards: 4,
  },
  globalRealRunsPerDay: {
    kind: "fixed window",
    rate: GLOBAL_REAL_RUNS_PER_DAY,
    period: DAY,
    start: 0,
    shards: 4,
  },
  // Dedicated BYOK Run buckets (bounds Convex action slots without touching shared limits).
  byokRunsPerKeyPerMinute: {
    kind: "token bucket",
    rate: BYOK_RUNS_PER_KEY_PER_MINUTE,
    period: MINUTE,
    capacity: BYOK_RUNS_PER_KEY_PER_MINUTE,
  },
  byokRunsGlobalPerMinute: {
    kind: "token bucket",
    rate: BYOK_RUNS_GLOBAL_PER_MINUTE,
    period: MINUTE,
    capacity: BYOK_RUNS_GLOBAL_PER_MINUTE,
    shards: 4,
  },
  createApiKeyPerHour: {
    kind: "token bucket",
    rate: 10,
    period: HOUR,
    capacity: 10,
  },
  globalCreateApiKeyPerHour: {
    kind: "token bucket",
    rate: 200,
    period: HOUR,
    capacity: 200,
    shards: 4,
  },
  // UI demo Sessions, keyed per visitor (`demoSessionRateKey`).
  demoSessionsPerVisitorPerMinute: {
    kind: "token bucket",
    rate: DEMO_SESSIONS_PER_VISITOR_PER_MINUTE,
    period: MINUTE,
    capacity: DEMO_SESSIONS_PER_VISITOR_PER_MINUTE,
  },
  demoSessionsPerVisitorPerDay: {
    kind: "fixed window",
    rate: DEMO_SESSIONS_PER_VISITOR_PER_DAY,
    period: DAY,
    start: 0,
  },
  globalDemoSessionsPerDay: {
    kind: "fixed window",
    rate: GLOBAL_DEMO_SESSIONS_PER_DAY,
    period: DAY,
    start: 0,
    shards: 4,
  },
  realSessionsPerMinute: {
    kind: "token bucket",
    rate: REAL_SESSIONS_PER_SCOPE_PER_MINUTE,
    period: MINUTE,
    capacity: REAL_SESSIONS_PER_SCOPE_PER_MINUTE,
  },
  globalRealSessionsPerMinute: {
    kind: "token bucket",
    rate: GLOBAL_REAL_SESSIONS_PER_MINUTE,
    period: MINUTE,
    capacity: GLOBAL_REAL_SESSIONS_PER_MINUTE,
  },
  globalRealSessionsPerDay: {
    kind: "fixed window",
    rate: 60,
    period: DAY,
    start: 0,
  },
  // Dedicated BYOK Session buckets (bounds Convex action slots without touching shared limits).
  byokSessionsPerKeyPerMinute: {
    kind: "token bucket",
    rate: BYOK_SESSIONS_PER_KEY_PER_MINUTE,
    period: MINUTE,
    capacity: BYOK_SESSIONS_PER_KEY_PER_MINUTE,
  },
  byokSessionsGlobalPerMinute: {
    kind: "token bucket",
    rate: BYOK_SESSIONS_GLOBAL_PER_MINUTE,
    period: MINUTE,
    capacity: BYOK_SESSIONS_GLOBAL_PER_MINUTE,
    shards: 4,
  },
  explanationsPerOwnerPerHour: {
    kind: "token bucket",
    rate: EXPLANATIONS_PER_OWNER_PER_HOUR,
    period: HOUR,
    capacity: EXPLANATIONS_PER_OWNER_PER_HOUR,
  },
  explanationsPerOwnerPerDay: {
    kind: "fixed window",
    rate: EXPLANATIONS_PER_OWNER_PER_DAY,
    period: DAY,
    start: 0,
  },
  globalExplanationsPerDay: {
    kind: "fixed window",
    rate: GLOBAL_EXPLANATIONS_PER_DAY,
    period: DAY,
    start: 0,
    shards: 4,
  },
});

/**
 * Reactive trip check for queries (Route Preview). Never reads the clock: the
 * day comes from `dayKey` or the latest ledger row. Also reads the sharded
 * spend so a crossed cap shows before `internalSyncRunBudgetCap` latches it.
 */
export async function readBudgetTrippedInQuery(
  ctx: QueryCtx,
  dayKey?: string,
): Promise<boolean> {
  const effectiveCap = getDailyBudgetCapUsd();
  if (effectiveCap === 0) return false;
  const doc = await readBudgetLedgerDoc(ctx, dayKey);
  const resolvedDayKey = dayKey ?? doc?.dayKey;
  if (!resolvedDayKey) return false;
  const totalMicroUsd = await shardedCounter.count(
    ctx,
    runBudgetSpendKey(resolvedDayKey),
  );
  return (
    microUsdToUsd(totalMicroUsd) >= effectiveCap ||
    (doc?.tripped === true && doc.capUsd === effectiveCap)
  );
}

/** The `budgetLedger` row for `dayKey`, or the latest row when omitted. */
async function readBudgetLedgerDoc(ctx: QueryCtx, dayKey?: string) {
  return dayKey
    ? await ctx.db
        .query("budgetLedger")
        .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
        .first()
    : await ctx.db
        .query("budgetLedger")
        .withIndex("by_dayKey")
        .order("desc")
        .first();
}

export async function readBudgetTrippedInMutation(
  ctx: MutationCtx,
  nowMs: number,
): Promise<boolean> {
  const capUsd = getDailyBudgetCapUsd();
  if (capUsd === 0) return false;
  const dayKey = getUtcDayKey(nowMs);
  const doc = await readBudgetLedgerDoc(ctx, dayKey);
  if (!doc) return false;
  // Same cap as when the row was written: trust the latch, no shard reads.
  if (doc.capUsd === capUsd) return doc.tripped || doc.spentUsd >= capUsd;
  // A changed cap (raised, lowered, or switched from 0 to positive mid-day)
  // reads the exact sharded spend because untripped anchor rows store spentUsd=0.
  const totalMicroUsd = await shardedCounter.count(
    ctx,
    runBudgetSpendKey(dayKey),
  );
  return Math.max(doc.spentUsd, microUsdToUsd(totalMicroUsd)) >= capUsd;
}

export async function enforceSharedRunGuardrails(
  ctx: MutationCtx,
  args: {
    /** `"ui"` uses the per-visitor limits, `"sdk"` the per-API-key limits. */
    source: "ui" | "sdk";
    scopeKey: string;
    providerIds: ProviderId[];
    now: number;
  },
): Promise<void> {
  // Local attempts consume the same rate limits, but never cloud spend.
  const count = args.providerIds.length;
  if (count <= 0) return;

  const capUsd = getDailyBudgetCapUsd();
  const tripped =
    args.providerIds.some(isRealProvider) &&
    (await readBudgetTrippedInMutation(ctx, args.now));
  if (tripped) {
    throw new ConvexError({
      code: "budget_exceeded",
      message: `Daily shared real-provider budget ($${capUsd.toFixed(2)}/day) reached. Enter BYOK keys to continue.`,
      retryAfterMs: msUntilNextUtcDay(args.now),
    });
  }

  const [minuteName, dayName] =
    args.source === "ui"
      ? (["visitorRealRunsPerMinute", "visitorRealRunsPerDay"] as const)
      : (["realRunsPerMinute", "realRunsPerDay"] as const);
  const scopeLimit = (name: typeof minuteName | typeof dayName) => ({
    name,
    key: args.scopeKey,
    count,
  });
  const globalArgs = { key: "global", count } as const;
  const okResult = { ok: true } as const;

  // All-or-nothing, touching as few shards as possible. The per-visitor/key
  // buckets are unsharded, so `check` them first. The sharded global buckets
  // are consumed with `limit` directly: a `check` plus a `limit` on a sharded
  // bucket would sample up to every shard and could pass on one pair of shards
  // and fail on another.
  const checks = await Promise.all([
    rateLimiter.check(ctx, minuteName, scopeLimit(minuteName)),
    rateLimiter.check(ctx, dayName, scopeLimit(dayName)),
  ]);
  throwIfRealRunsRateLimited(
    [checks[0], checks[1], okResult, okResult],
    args.now,
  );

  // Minute first: sharded `credit()` in @convex-dev/rate-limiter samples only
  // two random shards and discards overflow. Checking the 60/min bucket first
  // guarantees a minute-capped burst never debits or leaks 24-hour daily
  // tokens; if the daily cap is already exhausted, any lossy minute refund
  // only affects a 60s token bucket while the day is already closed.
  const globalMinute = await rateLimiter.limit(
    ctx,
    "globalRealRunsPerMinute",
    globalArgs,
  );
  throwIfRealRunsRateLimited(
    [checks[0], checks[1], globalMinute, okResult],
    args.now,
  );

  const globalDay = await rateLimiter.limit(
    ctx,
    "globalRealRunsPerDay",
    globalArgs,
  );
  if (!globalDay.ok) {
    await rateLimiter.credit(ctx, "globalRealRunsPerMinute", globalArgs);
    throwIfRealRunsRateLimited(
      [checks[0], checks[1], okResult, globalDay],
      args.now,
    );
  }

  const consumed = await Promise.all([
    rateLimiter.limit(ctx, minuteName, scopeLimit(minuteName)),
    rateLimiter.limit(ctx, dayName, scopeLimit(dayName)),
  ]);
  // Backstop for drift between `check` and `limit`; cannot trip today because
  // nothing else writes these buckets inside this mutation.
  if (!consumed[0].ok || !consumed[1].ok) {
    await rateLimiter.credit(ctx, "globalRealRunsPerMinute", globalArgs);
    await rateLimiter.credit(ctx, "globalRealRunsPerDay", globalArgs);
    throwIfRealRunsRateLimited(
      [consumed[0], consumed[1], okResult, okResult],
      args.now,
    );
  }
}
function throwIfRealRunsRateLimited(
  [minuteLimit, dayLimit, globalMinuteLimit, globalDayLimit]: Array<{
    ok: boolean;
    retryAfter?: number;
  }>,
  now: number,
): void {
  if (!minuteLimit.ok || !globalMinuteLimit.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message:
        "Shared real-provider per-minute rate limit reached. Try again shortly or enter BYOK keys.",
      retryAfterMs:
        Math.max(
          minuteLimit.ok ? 0 : (minuteLimit.retryAfter ?? 60_000),
          globalMinuteLimit.ok ? 0 : (globalMinuteLimit.retryAfter ?? 60_000),
        ) || 60_000,
    });
  }

  if (!dayLimit.ok || !globalDayLimit.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message:
        "Shared real-provider daily rate limit reached. Enter BYOK keys to continue.",
      retryAfterMs:
        Math.max(
          dayLimit.ok ? 0 : (dayLimit.retryAfter ?? msUntilNextUtcDay(now)),
          globalDayLimit.ok
            ? 0
            : (globalDayLimit.retryAfter ?? msUntilNextUtcDay(now)),
        ) || msUntilNextUtcDay(now),
    });
  }
}

async function enforceByokPerMinuteBuckets(
  ctx: MutationCtx,
  args: {
    scopeKey: string;
    perKeyName: "byokRunsPerKeyPerMinute" | "byokSessionsPerKeyPerMinute";
    globalName: "byokRunsGlobalPerMinute" | "byokSessionsGlobalPerMinute";
    perKeyMessage: string;
    globalMessage: string;
  },
): Promise<void> {
  const perKeyArgs = { key: args.scopeKey, count: 1 } as const;
  const globalArgs = { key: "global", count: 1 } as const;

  const perKeyCheck = await rateLimiter.check(ctx, args.perKeyName, perKeyArgs);
  if (!perKeyCheck.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message: args.perKeyMessage,
      retryAfterMs: perKeyCheck.retryAfter || 60_000,
    });
  }

  const globalLimit = await rateLimiter.limit(ctx, args.globalName, globalArgs);
  if (!globalLimit.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message: args.globalMessage,
      retryAfterMs: globalLimit.retryAfter || 60_000,
    });
  }

  const perKeyLimit = await rateLimiter.limit(ctx, args.perKeyName, perKeyArgs);
  if (!perKeyLimit.ok) {
    await rateLimiter.credit(ctx, args.globalName, globalArgs);
    throw new ConvexError({
      code: "rate_limited",
      message: args.perKeyMessage,
      retryAfterMs: perKeyLimit.retryAfter || 60_000,
    });
  }
}

/** Enforces dedicated per-caller and global per-minute limits on BYOK Runs without touching shared quotas. */
export async function enforceByokRunGuardrails(
  ctx: MutationCtx,
  args: { scopeKey: string },
): Promise<void> {
  await enforceByokPerMinuteBuckets(ctx, {
    scopeKey: args.scopeKey,
    perKeyName: "byokRunsPerKeyPerMinute",
    globalName: "byokRunsGlobalPerMinute",
    perKeyMessage: "BYOK run per-minute rate limit reached. Try again shortly.",
    globalMessage:
      "Global BYOK run per-minute rate limit reached. Try again shortly.",
  });
}

/** Enforces dedicated per-caller and global per-minute limits on BYOK Sessions without touching shared quotas. */
export async function enforceByokSessionGuardrails(
  ctx: MutationCtx,
  args: { scopeKey: string },
): Promise<void> {
  await enforceByokPerMinuteBuckets(ctx, {
    scopeKey: args.scopeKey,
    perKeyName: "byokSessionsPerKeyPerMinute",
    globalName: "byokSessionsGlobalPerMinute",
    perKeyMessage:
      "BYOK session per-minute rate limit reached. Try again shortly.",
    globalMessage:
      "Global BYOK session per-minute rate limit reached. Try again shortly.",
  });
}

export type RunBudgetState = {
  spentUsd: number;
  capUsd: number;
  tripped: boolean;
};

/**
 * Records one real Run's spend with write-only sharded counters, so
 * concurrent `submitRun` and `internalCompleteAttempt` mutations never contend
 * on the `budgetLedger` row. The ledger is latched later by
 * `syncRunBudgetCap`: inline when `syncCapImmediately` is set or one Run alone
 * reaches the cap, otherwise from a scheduled mutation. Returns the synced
 * state when it ran inline, else `null`.
 */
export async function recordRealProviderSpend(
  ctx: MutationCtx,
  args: {
    costUsd: number;
    now: number;
    syncCapImmediately?: boolean;
  },
): Promise<RunBudgetState | null> {
  const dayKey = getUtcDayKey(args.now);
  const capUsd = getDailyBudgetCapUsd();
  const increment = Math.max(0, args.costUsd);

  await Promise.all([
    shardedCounter.add(
      ctx,
      runBudgetSpendKey(dayKey),
      usdToMicroUsd(increment),
    ),
    shardedCounter.add(ctx, runBudgetCountKey(dayKey), 1),
  ]);

  if (args.syncCapImmediately || (capUsd > 0 && increment >= capUsd)) {
    return await syncRunBudgetCap(ctx, { dayKey, now: args.now, capUsd });
  }
  await ctx.scheduler.runAfter(
    0,
    internal.guardrails.internalSyncRunBudgetCap,
    { dayKey, now: args.now },
  );
  return null;
}

/** Adjust a previously recorded cancellation estimate without counting another Run. */
export async function adjustRealProviderSpend(
  ctx: MutationCtx,
  args: { deltaUsd: number; recordedAt: number; now: number },
): Promise<void> {
  const deltaMicroUsd = Math.round(args.deltaUsd * 1_000_000);
  if (deltaMicroUsd === 0) return;
  const dayKey = getUtcDayKey(args.recordedAt);
  await shardedCounter.add(ctx, runBudgetSpendKey(dayKey), deltaMicroUsd);
  await ctx.scheduler.runAfter(
    0,
    internal.guardrails.internalSyncRunBudgetCap,
    { dayKey, now: args.now },
  );
}

/**
 * Reads the exact sharded totals and updates the `budgetLedger` row only when
 * needed: one anchor insert per UTC day (so queries can find the latest day
 * without a clock) and one latch when the cap is crossed.
 */
export async function syncRunBudgetCap(
  ctx: MutationCtx,
  args: { dayKey: string; now: number; capUsd?: number },
): Promise<RunBudgetState> {
  const capUsd = args.capUsd ?? getDailyBudgetCapUsd();
  const existing = await readBudgetLedgerDoc(ctx, args.dayKey);
  // Already latched at this cap: skip the shard scan.
  if (
    existing &&
    capUsd > 0 &&
    existing.tripped &&
    existing.capUsd === capUsd
  ) {
    return { spentUsd: existing.spentUsd, capUsd, tripped: true };
  }

  const [totalMicroUsd, realRunsCount] = await Promise.all([
    shardedCounter.count(ctx, runBudgetSpendKey(args.dayKey)),
    shardedCounter.count(ctx, runBudgetCountKey(args.dayKey)),
  ]);
  const spentUsd = microUsdToUsd(totalMicroUsd);
  const tripped = capUsd > 0 && spentUsd >= capUsd;

  if (!existing) {
    await ctx.db.insert("budgetLedger", {
      dayKey: args.dayKey,
      spentUsd: tripped ? spentUsd : 0,
      capUsd,
      realRunsCount: tripped ? realRunsCount : 0,
      tripped,
      updatedAt: args.now,
    });
  } else if (existing.tripped !== tripped || existing.capUsd !== capUsd) {
    await ctx.db.patch("budgetLedger", existing._id, {
      spentUsd,
      capUsd,
      realRunsCount,
      tripped,
      updatedAt: args.now,
    });
  }
  return { spentUsd, capUsd, tripped };
}

export const internalConsumeSessionPreviewRateLimit = internalMutation({
  args: { scopeKey: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const result = await rateLimiter.limit(
      ctx,
      "sessionPreviewPerCallerPerMinute",
      { key: args.scopeKey, count: 1 },
    );
    if (!result.ok) {
      throw new ConvexError({
        code: "rate_limited",
        message: "Preview URL rate limit exceeded. Try again shortly.",
        retryAfterMs: result.retryAfter,
      });
    }
    return null;
  },
});

export const internalSyncRunBudgetCap = internalMutation({
  args: { dayKey: v.string(), now: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await syncRunBudgetCap(ctx, { dayKey: args.dayKey, now: args.now });
    return null;
  },
});

export const internalRecordSpend = internalMutation({
  args: {
    costUsd: v.number(),
    dayKey: v.optional(v.string()),
  },
  returns: v.object({
    spentUsd: v.number(),
    capUsd: v.number(),
    tripped: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = args.dayKey
      ? Date.parse(`${args.dayKey}T12:00:00.000Z`) || Date.now()
      : Date.now();
    const state = await recordRealProviderSpend(ctx, {
      costUsd: args.costUsd,
      now,
      syncCapImmediately: true,
    });
    // `syncCapImmediately` always syncs inline.
    return state!;
  },
});

export const getBudgetStatus = query({
  args: { dayKey: v.optional(v.string()) },
  returns: budgetStatusValidator,
  handler: async (ctx, args) => {
    const capUsd = getDailyBudgetCapUsd();
    // Never read the clock in a query: use the requested day or the latest
    // ledger row, which `syncRunBudgetCap` anchors once per UTC day.
    const doc = await readBudgetLedgerDoc(ctx, args.dayKey);
    const resolvedDayKey = args.dayKey ?? doc?.dayKey;

    if (!resolvedDayKey) {
      return {
        dayKey: "today",
        spentUsd: 0,
        capUsd,
        remainingUsd: capUsd,
        realRunsCount: 0,
        tripped: false,
      };
    }

    const [totalMicroUsd, realRunsCount] = await Promise.all([
      shardedCounter.count(ctx, runBudgetSpendKey(resolvedDayKey)),
      shardedCounter.count(ctx, runBudgetCountKey(resolvedDayKey)),
    ]);
    const spentUsd = microUsdToUsd(totalMicroUsd);
    const effectiveCap = capUsd;
    return {
      dayKey: resolvedDayKey,
      spentUsd,
      capUsd: effectiveCap,
      remainingUsd:
        effectiveCap === 0
          ? 0
          : Math.max(0, Number((effectiveCap - spentUsd).toFixed(6))),
      realRunsCount: Math.max(0, realRunsCount),
      tripped:
        effectiveCap > 0 &&
        (spentUsd >= effectiveCap ||
          (doc?.tripped === true && doc.capUsd === effectiveCap)),
    };
  },
});
export async function readSessionBudgetTrippedInQuery(
  ctx: QueryCtx,
  dayKey?: string,
): Promise<boolean> {
  const configuredCapUsd = getSessionDailyBudgetCapUsd();
  if (configuredCapUsd === 0) return false;
  const doc = dayKey
    ? await ctx.db
        .query("sessionBudgetLedger")
        .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
        .first()
    : await ctx.db
        .query("sessionBudgetLedger")
        .withIndex("by_dayKey")
        .order("desc")
        .first();

  return evaluateDailyLedgerCap(configuredCapUsd, doc).tripped;
}

export async function canAffordSessionBudget(
  ctx: QueryCtx,
  args: {
    now: number;
    estimatedCostUsd: number;
    isDemoUi?: boolean;
  },
): Promise<boolean> {
  const configuredCapUsd = getSessionDailyBudgetCapUsd();
  if (configuredCapUsd === 0) return true;
  const dayKey = getUtcDayKey(args.now);
  const ledger = await ctx.db
    .query("sessionBudgetLedger")
    .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
    .first();
  const { effectiveCap, tripped } = evaluateDailyLedgerCap(
    configuredCapUsd,
    ledger,
  );
  const spentUsd = ledger?.spentUsd ?? 0;
  if (tripped || spentUsd + args.estimatedCostUsd > effectiveCap) {
    return false;
  }
  if (args.isDemoUi) {
    const demoCapUsd = getDemoSessionDailyBudgetCapUsd();
    const demoSpentUsd = ledger?.demoSpentUsd ?? 0;
    if (
      demoCapUsd > 0 &&
      (demoSpentUsd >= demoCapUsd ||
        demoSpentUsd + args.estimatedCostUsd > demoCapUsd)
    ) {
      return false;
    }
  }
  return true;
}

export async function countActiveRealSessions(
  ctx: MutationCtx,
  excludeSessionId?: Id<"sessions">,
): Promise<number> {
  const activeStatuses = ["queued", "booting", "ready", "closing"] as const;
  const batches = await Promise.all(
    activeStatuses.map((status) =>
      ctx.db
        .query("sessions")
        .withIndex("by_status_isByok", (q) =>
          q.eq("status", status).eq("isByok", false),
        )
        .take(50),
    ),
  );

  let count = 0;
  for (const batch of batches) {
    for (const row of batch) {
      if (excludeSessionId && row._id === excludeSessionId) continue;
      const targetProvider = row.selectedProvider ?? row.pinnedProvider;
      if (targetProvider) {
        count += 1;
      }
    }
  }
  return count;
}

export async function countActiveRealSessionBreakdown(
  ctx: MutationCtx,
  excludeSessionId?: Id<"sessions">,
): Promise<{ total: number; demoUi: number }> {
  const activeStatuses = ["queued", "booting", "ready", "closing"] as const;
  const batches = await Promise.all(
    activeStatuses.map((status) =>
      ctx.db
        .query("sessions")
        .withIndex("by_status_isByok", (q) =>
          q.eq("status", status).eq("isByok", false),
        )
        .take(50),
    ),
  );
  let total = 0;
  let demoUi = 0;
  for (const batch of batches) {
    for (const row of batch) {
      if (excludeSessionId && row._id === excludeSessionId) continue;
      const targetProvider = row.selectedProvider ?? row.pinnedProvider;
      if (targetProvider) {
        total += 1;
        if (row.source === "ui" && !row.apiKeyId) {
          demoUi += 1;
        }
      }
    }
  }
  return { total, demoUi };
}

export async function enforceSessionBudget(
  ctx: Pick<QueryCtx, "db">,
  args: {
    now: number;
    isDemoUi?: boolean;
    estimatedCostUsd: number;
  },
): Promise<void> {
  const configuredCapUsd = getSessionDailyBudgetCapUsd();
  if (configuredCapUsd === 0) return;
  const dayKey = getUtcDayKey(args.now);
  const ledger = await ctx.db
    .query("sessionBudgetLedger")
    .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
    .first();
  const { effectiveCap, tripped } = evaluateDailyLedgerCap(
    configuredCapUsd,
    ledger,
  );
  const spentUsd = ledger?.spentUsd ?? 0;
  if (tripped || spentUsd + args.estimatedCostUsd > effectiveCap) {
    throw new ConvexError({
      code: "budget_exceeded",
      message: `Daily real-session budget ($${effectiveCap.toFixed(2)}/day) reached. Supply stateless BYOK headers to continue.`,
      retryAfterMs: msUntilNextUtcDay(args.now),
    });
  }
  if (args.isDemoUi) {
    const demoCapUsd = getDemoSessionDailyBudgetCapUsd();
    const demoSpentUsd = ledger?.demoSpentUsd ?? 0;
    if (
      demoCapUsd > 0 &&
      (demoSpentUsd >= demoCapUsd ||
        demoSpentUsd + args.estimatedCostUsd > demoCapUsd)
    ) {
      throw new ConvexError({
        code: "budget_exceeded",
        message: `Daily UI demo session budget ($${demoCapUsd.toFixed(2)}/day) reached. Supply stateless BYOK headers to continue.`,
        retryAfterMs: msUntilNextUtcDay(args.now),
      });
    }
  }
}

export async function enforceSessionRealGuardrails(
  ctx: MutationCtx,
  args: {
    now: number;
    scopeKey: string;
    isDemoUi?: boolean;
    excludeSessionId?: Id<"sessions">;
    skipRateLimit?: boolean;
    /** null for local Sessions, which still take a shared slot and consume rate limits. */
    estimatedCostUsd: number | null;
  },
): Promise<void> {
  if (args.estimatedCostUsd !== null) {
    await enforceSessionBudget(ctx, {
      ...args,
      estimatedCostUsd: args.estimatedCostUsd,
    });
  }

  const maxActive = getMaxActiveRealSessions();
  const active = await countActiveRealSessionBreakdown(
    ctx,
    args.excludeSessionId,
  );
  // UI demo Sessions never take the last RESERVED_OPERATOR_SESSION_SLOTS
  // slots, so operator and API-key Sessions can always start one.
  const demoSlotCeiling = maxActive - RESERVED_OPERATOR_SESSION_SLOTS;
  if (
    args.isDemoUi &&
    (active.demoUi >= MAX_ACTIVE_DEMO_SESSIONS ||
      active.total >= demoSlotCeiling)
  ) {
    throw new ConvexError({
      code: "concurrency_limit",
      message:
        "UI demo session concurrency limit reached. Try again shortly or connect BYOK.",
      retryAfterMs: 30_000,
    });
  }
  if (active.total >= maxActive) {
    throw new ConvexError({
      code: "concurrency_limit",
      message: `Active real session limit (${maxActive}) reached. Close or kill an existing session first.`,
      retryAfterMs: 30_000,
    });
  }

  if (!args.skipRateLimit) {
    if (args.isDemoUi) {
      const [demoMin, demoDay, demoGlobalDay] = await Promise.all([
        rateLimiter.limit(ctx, "demoSessionsPerVisitorPerMinute", {
          key: args.scopeKey,
          count: 1,
        }),
        rateLimiter.limit(ctx, "demoSessionsPerVisitorPerDay", {
          key: args.scopeKey,
          count: 1,
        }),
        rateLimiter.limit(ctx, "globalDemoSessionsPerDay", {
          key: "global",
          count: 1,
        }),
      ]);
      if (!demoMin.ok) {
        throw new ConvexError({
          code: "rate_limited",
          message:
            "UI demo session rate limit reached. Try again shortly or connect BYOK.",
          retryAfterMs: demoMin.retryAfter ?? 60_000,
        });
      }
      if (!demoDay.ok || !demoGlobalDay.ok) {
        throw new ConvexError({
          code: "rate_limited",
          message:
            "Daily UI demo session limit reached. Try again tomorrow or connect BYOK.",
          retryAfterMs:
            Math.max(
              demoDay.ok ? 0 : (demoDay.retryAfter ?? 0),
              demoGlobalDay.ok ? 0 : (demoGlobalDay.retryAfter ?? 0),
            ) || msUntilNextUtcDay(args.now),
        });
      }
    }

    // UI demo Sessions have their own global daily cap above, so they do not
    // spend the operator and API-key daily Session budget.
    const [sessMinute, sessGlobalMinute] = await Promise.all([
      rateLimiter.limit(ctx, "realSessionsPerMinute", {
        key: args.scopeKey,
        count: 1,
      }),
      rateLimiter.limit(ctx, "globalRealSessionsPerMinute", {
        key: "global",
        count: 1,
      }),
    ]);

    if (!sessMinute.ok || !sessGlobalMinute.ok) {
      throw new ConvexError({
        code: "rate_limited",
        message:
          "Shared real-session per-minute rate limit reached. Try again shortly or connect BYOK.",
        retryAfterMs:
          Math.max(
            sessMinute.ok ? 0 : (sessMinute.retryAfter ?? 60_000),
            sessGlobalMinute.ok ? 0 : (sessGlobalMinute.retryAfter ?? 60_000),
          ) || 60_000,
      });
    }

    if (!args.isDemoUi) {
      const sessGlobalDay = await rateLimiter.limit(
        ctx,
        "globalRealSessionsPerDay",
        { key: "global", count: 1 },
      );
      if (!sessGlobalDay.ok) {
        throw new ConvexError({
          code: "rate_limited",
          message:
            "Daily shared real-session rate limit reached. Connect BYOK keys to continue.",
          retryAfterMs: sessGlobalDay.retryAfter ?? msUntilNextUtcDay(args.now),
        });
      }
    }
  }
}

export async function recordRealSessionSpend(
  ctx: MutationCtx,
  args: {
    costUsd: number;
    now: number;
    isDemoUi?: boolean;
  },
): Promise<{ spentUsd: number; capUsd: number; tripped: boolean }> {
  const dayKey = getUtcDayKey(args.now);
  const capUsd = getSessionDailyBudgetCapUsd();
  const increment = Math.max(0, args.costUsd);
  const demoIncrement = args.isDemoUi ? increment : 0;

  const existing = await ctx.db
    .query("sessionBudgetLedger")
    .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
    .first();

  if (existing) {
    const spentUsd = Number((existing.spentUsd + increment).toFixed(6));
    const demoSpentUsd = Number(
      ((existing.demoSpentUsd ?? 0) + demoIncrement).toFixed(6),
    );
    const tripped = capUsd > 0 && spentUsd >= capUsd;
    await ctx.db.patch("sessionBudgetLedger", existing._id, {
      spentUsd,
      demoSpentUsd,
      capUsd,
      realSessionsCount: existing.realSessionsCount + 1,
      tripped,
      updatedAt: args.now,
    });
    return { spentUsd, capUsd, tripped };
  }

  const spentUsd = Number(increment.toFixed(6));
  const demoSpentUsd = Number(demoIncrement.toFixed(6));
  const tripped = capUsd > 0 && spentUsd >= capUsd;
  await ctx.db.insert("sessionBudgetLedger", {
    dayKey,
    spentUsd,
    demoSpentUsd,
    capUsd,
    realSessionsCount: 1,
    tripped,
    updatedAt: args.now,
  });
  return { spentUsd, capUsd, tripped };
}

export const internalRecordSessionSpend = internalMutation({
  args: {
    costUsd: v.number(),
    dayKey: v.optional(v.string()),
  },
  returns: v.object({
    spentUsd: v.number(),
    capUsd: v.number(),
    tripped: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = args.dayKey
      ? Date.parse(`${args.dayKey}T12:00:00.000Z`) || Date.now()
      : Date.now();
    return await recordRealSessionSpend(ctx, {
      costUsd: args.costUsd,
      now,
    });
  },
});

export const getSessionBudgetStatus = query({
  args: { dayKey: v.optional(v.string()) },
  returns: sessionBudgetStatusValidator,
  handler: async (ctx, args) => {
    const capUsd = getSessionDailyBudgetCapUsd();
    const doc = args.dayKey
      ? await ctx.db
          .query("sessionBudgetLedger")
          .withIndex("by_dayKey", (q) => q.eq("dayKey", args.dayKey!))
          .first()
      : await ctx.db
          .query("sessionBudgetLedger")
          .withIndex("by_dayKey")
          .order("desc")
          .first();

    if (!doc) {
      return {
        dayKey: args.dayKey ?? "today",
        spentUsd: 0,
        capUsd,
        remainingUsd: capUsd,
        realSessionsCount: 0,
        tripped: false,
      };
    }

    const spentUsd = doc.spentUsd;
    const { effectiveCap, tripped } = evaluateDailyLedgerCap(capUsd, doc);
    return {
      dayKey: doc.dayKey,
      spentUsd,
      capUsd: effectiveCap,
      remainingUsd:
        effectiveCap === 0
          ? 0
          : Math.max(0, Number((effectiveCap - spentUsd).toFixed(6))),
      realSessionsCount: doc.realSessionsCount,
      tripped,
    };
  },
});

/**
 * Admission for one Nebius call behind a Run Explanation: the explanation USD
 * ledger, then per-owner hourly/daily and global daily limits. Throws a
 * structured `budget_exceeded` / `rate_limited` ConvexError with `retryAfterMs`
 * and `window` ("hour" | "day"). Rolled back with the calling mutation.
 */
export async function enforceExplanationGuardrails(
  ctx: MutationCtx,
  args: { ownerKey: string; now: number },
): Promise<void> {
  const capUsd = getExplanationDailyBudgetCapUsd();
  if (capUsd > 0) {
    const ledger = await ctx.db
      .query("explanationBudgetLedger")
      .withIndex("by_dayKey", (q) => q.eq("dayKey", getUtcDayKey(args.now)))
      .first();
    const { effectiveCap, tripped } = evaluateDailyLedgerCap(capUsd, ledger);
    if (tripped) {
      throw new ConvexError({
        code: "budget_exceeded",
        message: `Explanations paused until tomorrow: the daily explanation budget ($${effectiveCap.toFixed(2)}/day) is used up.`,
        retryAfterMs: msUntilNextUtcDay(args.now),
        window: "day",
      });
    }
  }

  const [ownerHour, ownerDay, globalDay] = await Promise.all([
    rateLimiter.limit(ctx, "explanationsPerOwnerPerHour", {
      key: args.ownerKey,
    }),
    rateLimiter.limit(ctx, "explanationsPerOwnerPerDay", {
      key: args.ownerKey,
    }),
    rateLimiter.limit(ctx, "globalExplanationsPerDay", { key: "global" }),
  ]);

  if (!ownerDay.ok || !globalDay.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message:
        "Explanations paused until tomorrow: the daily limit is reached.",
      retryAfterMs:
        Math.max(
          ownerDay.ok ? 0 : (ownerDay.retryAfter ?? 0),
          globalDay.ok ? 0 : (globalDay.retryAfter ?? 0),
        ) || msUntilNextUtcDay(args.now),
      window: "day",
    });
  }
  if (!ownerHour.ok) {
    throw new ConvexError({
      code: "rate_limited",
      message: `Explanation limit reached (${EXPLANATIONS_PER_OWNER_PER_HOUR} per hour). Try again later.`,
      retryAfterMs: ownerHour.retryAfter ?? 60 * 60 * 1000,
      window: "hour",
    });
  }
}

export async function recordExplanationSpend(
  ctx: MutationCtx,
  args: { costUsd: number; now: number },
): Promise<{ spentUsd: number; capUsd: number; tripped: boolean }> {
  const dayKey = getUtcDayKey(args.now);
  const capUsd = getExplanationDailyBudgetCapUsd();
  const increment = Math.max(0, args.costUsd);

  const existing = await ctx.db
    .query("explanationBudgetLedger")
    .withIndex("by_dayKey", (q) => q.eq("dayKey", dayKey))
    .first();

  if (existing) {
    const spentUsd = Number((existing.spentUsd + increment).toFixed(8));
    const tripped = capUsd > 0 && spentUsd >= capUsd;
    await ctx.db.patch("explanationBudgetLedger", existing._id, {
      spentUsd,
      capUsd,
      explanationsCount: existing.explanationsCount + 1,
      tripped,
      updatedAt: args.now,
    });
    return { spentUsd, capUsd, tripped };
  }

  const spentUsd = Number(increment.toFixed(8));
  const tripped = capUsd > 0 && spentUsd >= capUsd;
  await ctx.db.insert("explanationBudgetLedger", {
    dayKey,
    spentUsd,
    capUsd,
    explanationsCount: 1,
    tripped,
    updatedAt: args.now,
  });
  return { spentUsd, capUsd, tripped };
}
