import type {
  Plan,
  PlanReason,
  ProviderId,
  SessionByokCredentials,
} from "@kubik-dev/sdk";
import type { KubikCliMode } from "../config.js";
import { CliError, type CliErrorCode } from "../errors.js";
import {
  formatDurationMs,
  formatKeyValue,
  formatUsd,
  writeJson,
} from "../output.js";
import type { CliCommandContext } from "./context.js";

/** Maps a failed Plan reason to the closed CLI error code `status --check` raises. */
function planReasonToCliErrorCode(reason: PlanReason): CliErrorCode {
  switch (reason) {
    case "no_provider":
    case "all_in_cooldown":
      return "no_eligible_provider";
    case "budget_exceeded":
    case "byok_required":
      return "forbidden";
    case "size_unsupported":
      return "size_unsupported";
    case "image_unsupported":
      return "image_unsupported";
    case "capabilities_unsupported":
      return "capabilities_unsupported";
    case "ttl_unsupported":
      return "bad_request";
    case "ok":
      return "no_eligible_provider";
  }
}

const BYOK_FIELD_PROVIDERS: ReadonlyArray<
  readonly [keyof SessionByokCredentials, ProviderId]
> = [
  ["daytonaApiKey", "daytona"],
  ["blaxelApiKey", "blaxel"],
  ["instaboxApiKey", "instabox"],
  ["boxdApiKey", "boxd"],
  ["luxorApiKey", "luxor"],
  ["modalTokenId", "modal"],
  ["vercelToken", "vercel"],
  ["spritesToken", "sprites"],
];

/** Structured `kubik status` report (also the `--json` payload after `ok`). */
export interface CliStatusReport {
  mode: KubikCliMode;
  baseUrl?: string;
  /** Names of Providers with active Remote BYOK credentials (never secret values). */
  byokProviders: ProviderId[];
  providers: {
    total: number;
    configured: number;
    healthy: number;
  };
  ready: boolean;
  plan: Plan;
}

/**
 * `kubik status [--check]`: verifies credentials and Provider readiness with a dry
 * Plan (kind "run") that never creates a sandbox. The SDK `PlanOptions` type has no
 * `command` field and `POST /v1/plan` does not accept one, so the dry Plan forwards
 * placement inputs only.
 */
export async function statusCommand(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;

  const [providers, plan] = await Promise.all([
    client.providers(),
    client.plan({ kind: "run" }),
  ]);

  const byokProviders: ProviderId[] = [];
  if (config.remoteByok) {
    for (const [field, providerId] of BYOK_FIELD_PROVIDERS) {
      if (config.remoteByok[field] && !byokProviders.includes(providerId)) {
        byokProviders.push(providerId);
      }
    }
  }

  const report: CliStatusReport = {
    mode: config.mode,
    ...(config.mode === "remote" ? { baseUrl: config.baseUrl } : {}),
    byokProviders,
    providers: {
      total: providers.length,
      configured: providers.filter((p) => p.status !== "unconfigured").length,
      healthy: providers.filter((p) => p.status === "healthy").length,
    },
    ready: plan.ok,
    plan,
  };

  if (parsed.flags.check === true && !plan.ok) {
    throw new CliError(
      planReasonToCliErrorCode(plan.reason),
      plan.message || `Kubik is not ready (plan reason: ${plan.reason}).`,
      {
        hint: "Run `kubik status` without --check to inspect the full report, or `kubik providers` to check Provider health.",
        details: { reason: plan.reason, walk: plan.walk },
      },
    );
  }

  if (json) {
    writeJson(io, { ok: true, ...report }, knownSecrets);
    return 0;
  }

  const entries: Array<readonly [string, unknown]> = [
    ["mode", report.mode],
    ...(report.baseUrl !== undefined
      ? ([["baseUrl", report.baseUrl]] as Array<readonly [string, unknown]>)
      : []),
    [
      "byokProviders",
      report.byokProviders.length > 0 ? report.byokProviders.join(", ") : "-",
    ],
    [
      "providers",
      `${report.providers.configured} configured, ${report.providers.healthy} healthy (${report.providers.total} total)`,
    ],
    [
      "plan",
      plan.ok
        ? `ready (reason: ${plan.reason})`
        : `not ready (reason: ${plan.reason}): ${plan.message}`,
    ],
  ];
  if (plan.placement) {
    entries.push([
      "placement",
      `${plan.placement.providerId} cost=${formatUsd(plan.estimatedCostUsd)} boot=${formatDurationMs(plan.placement.expectedBootMs)} total=${formatDurationMs(plan.placement.expectedTotalMs)}`,
    ]);
  }
  io.stdout.write(formatKeyValue(entries, knownSecrets));
  return 0;
}
