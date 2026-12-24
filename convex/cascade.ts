import { defineCascade } from "@convex-dev/cascade-delete";
import { components, internal } from "./_generated/api";
import { env, internalMutation } from "./_generated/server";
import schema from "./schema";

export const DEFAULT_RETENTION_DAYS = 30;
export const MAX_RETENTION_DAYS = 3650;

/**
 * Days to keep finished Runs, Races, Sessions and idempotency records.
 * Unset, empty, invalid or negative values fall back to the default. `0`
 * disables pruning. Positive values are floored and clamped to 1..3650.
 */
export function getRetentionDays(): number {
  const raw = env.RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_RETENTION_DAYS;
  if (parsed === 0) return 0;
  return Math.min(Math.max(Math.floor(parsed), 1), MAX_RETENTION_DAYS);
}

/**
 * ON DELETE rules for every `v.id(...)` field in `schema.ts`. The component
 * checks completeness at module load, so a new id field fails until it has a
 * rule here.
 *
 * Deleting a Run or Session with `cascade.delete` removes its children.
 * `restrict` keeps an API key from being hard-deleted while any record still
 * points at it (keys are soft-revoked through `revokedAt`). `_storage` ids
 * (`stagedRelayBlobs.storageId`) are not app tables, so the component takes no
 * rule for them; the 10-minute relay blob sweep owns that cleanup.
 */
const rules = defineCascade(components.cascadeDelete, schema, {
  attempts: { runId: "cascade" },
  runLogs: { runId: "cascade", attemptId: "noAction" },
  sandboxLeases: {
    runId: "cascade",
    sessionId: "cascade",
    attemptId: "noAction",
  },
  runExplanations: { runId: "cascade" },
  sessionCommands: { sessionId: "cascade" },
  sessionLogs: { sessionId: "cascade", commandId: "cascade" },
  races: { apiKeyId: "restrict", runIds: "noAction" },
  runs: { apiKeyId: "restrict" },
  sessions: { apiKeyId: "restrict" },
  idempotencyRecords: { apiKeyId: "restrict" },
});

export const step = rules.step(internalMutation);
export const cascade = rules.client(internal.cascade.step);
