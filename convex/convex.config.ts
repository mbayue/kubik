import { defineApp } from "convex/server";
import { v } from "convex/values";
import actionRetrier from "@convex-dev/action-retrier/convex.config.js";
import cascadeDelete from "@convex-dev/cascade-delete/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import shardedCounter from "@convex-dev/sharded-counter/convex.config.js";

const app = defineApp({
  env: {
    DAYTONA_API_KEY: v.optional(v.string()),
    BL_API_KEY: v.optional(v.string()),
    BL_WORKSPACE: v.optional(v.string()),
    BL_REGION: v.optional(v.string()),
    INSTABOX_API_KEY: v.optional(v.string()),
    BOXD_API_KEY: v.optional(v.string()),
    BOXD_REGION: v.optional(v.string()),
    LUXOR_API_KEY: v.optional(v.string()),
    MODAL_TOKEN_ID: v.optional(v.string()),
    MODAL_TOKEN_SECRET: v.optional(v.string()),
    MODAL_ENVIRONMENT: v.optional(v.string()),
    VERCEL_TOKEN: v.optional(v.string()),
    VERCEL_TEAM_ID: v.optional(v.string()),
    VERCEL_PROJECT_ID: v.optional(v.string()),
    SPRITES_TOKEN: v.optional(v.string()),
    ARCHIL_API_KEY: v.optional(v.string()),
    ARCHIL_REGION: v.optional(v.string()),
    BOAT_API_KEY: v.optional(v.string()),
    SMOL_CLOUD_TOKEN: v.optional(v.string()),
    KUBIK_DOCKER_ENABLED: v.optional(v.string()),
    DOCKER_HOST: v.optional(v.string()),
    KUBIK_DOCKER_IMAGE: v.optional(v.string()),
    DAILY_BUDGET_CAP_USD: v.optional(v.string()),
    SESSION_DAILY_BUDGET_CAP_USD: v.optional(v.string()),
    SESSION_MAX_TTL_SECONDS: v.optional(v.string()),
    MAX_ACTIVE_REAL_SESSIONS: v.optional(v.string()),
    SENTRY_DSN: v.optional(v.string()),
    SENTRY_ENVIRONMENT: v.optional(v.string()),
    NEBIUS_API_KEY: v.optional(v.string()),
    NEBIUS_MODEL_ID: v.optional(v.string()),
    NEBIUS_FALLBACK_MODEL_ID: v.optional(v.string()),
    EXPLANATION_DAILY_BUDGET_CAP_USD: v.optional(v.string()),
    RETENTION_DAYS: v.optional(v.string()),
  },
});
app.use(actionRetrier);
app.use(cascadeDelete);
app.use(rateLimiter);
app.use(shardedCounter);

export default app;
