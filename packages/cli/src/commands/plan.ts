import type {
  Plan,
  PlanKind,
  PlanOptions,
  SessionByokCredentials,
} from "@kubik-dev/sdk";
import { CliError } from "../errors.js";
import {
  formatDurationMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  writeJson,
} from "../output.js";
import type { CliCommandContext } from "./context.js";

function formatPlanHuman(plan: Plan, knownSecrets: readonly string[]): string {
  const entries: Array<readonly [string, unknown]> = [
    ["ok", plan.ok],
    ["reason", plan.reason],
    ["message", plan.message],
    ["kind", plan.kind],
    ["strategy", plan.strategy],
    [
      "placement",
      plan.placement
        ? `${plan.placement.providerId} cost=${formatUsd(plan.placement.estimatedCostUsd)} boot=${formatDurationMs(plan.placement.expectedBootMs)} total=${formatDurationMs(plan.placement.expectedTotalMs)}`
        : "-",
    ],
    [
      "fallbacks",
      plan.fallbacks.length > 0
        ? plan.fallbacks.map((f) => f.providerId).join(", ")
        : "-",
    ],
    ["estimatedCostUsd", formatUsd(plan.estimatedCostUsd)],
    ["quickFallbackMs", formatDurationMs(plan.quickFallbackMs)],
  ];
  let out = formatKeyValue(entries, knownSecrets);
  if (plan.walk.length > 0) {
    out += "walk:\n";
    out += formatTable(
      ["Provider", "Verdict", "Reason"],
      plan.walk.map((entry) => [
        entry.providerId,
        entry.verdict,
        entry.reason === "sessions_unsupported"
          ? "sessions_unsupported: Provider does not support Sessions"
          : (entry.reason ?? "-"),
      ]),
      knownSecrets,
    );
  }
  return out;
}

/**
 * `kubik plan <run|race|session> [command]`: read-only placement check.
 * Prints the full Plan to stdout and exits 0 when `plan.ok` is true, 1 otherwise.
 * The SDK `PlanOptions` type has no `command` field and `POST /v1/plan` does not
 * accept one, so the positional command words are accepted for UX parity but are
 * not forwarded; placement depends on size, image, require, and TTL inputs only.
 */
export async function planCommand(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const kind = parsed.subcommand as PlanKind;

  if (kind === "race") {
    const providers = flags.providers;
    if (!providers || providers.length < 2 || providers.length > 4) {
      throw new CliError(
        "bad_request",
        "plan race requires --providers with 2 to 4 distinct Provider IDs.",
        {
          hint: "Example: kubik plan race --providers daytona,instabox",
        },
      );
    }
  }

  // For kinds "run" and "session", configured Remote BYOK credentials are sent
  // automatically. --byok asserts that requirement explicitly and fails with
  // no_credentials when none are configured. Race plans never send BYOK
  // credentials.
  let byok: SessionByokCredentials | undefined;
  if (flags.byok === true) {
    if (kind === "race") {
      throw new CliError(
        "bad_request",
        "--byok applies only to `kubik plan run` and `kubik plan session`; Race plans never send BYOK credentials.",
      );
    }
    if (!config.remoteByok) {
      throw new CliError(
        "no_credentials",
        "--byok was passed but no Remote BYOK credentials are configured.",
        {
          hint: "Set KUBIK_BYOK_* variables (or KUBIK_REMOTE_BYOK=true with ambient Provider keys) before running plans with --byok.",
        },
      );
    }
  }
  if (kind !== "race" && config.remoteByok) {
    byok = config.remoteByok;
  }

  const options: PlanOptions = {
    kind,
    ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
    ...(flags.providers !== undefined ? { providers: flags.providers } : {}),
    ...(flags.policy !== undefined ? { policy: flags.policy } : {}),
    ...(flags.size !== undefined ? { size: flags.size } : {}),
    ...(flags.image !== undefined ? { image: flags.image } : {}),
    ...(flags.require !== undefined ? { require: flags.require } : {}),
    ...(flags.ttlSeconds !== undefined ? { ttlSeconds: flags.ttlSeconds } : {}),
    ...(byok !== undefined ? { byok } : {}),
  };

  const plan = await client.plan(options);

  if (json) {
    // The Plan object itself keeps `ok` at the top level for machine consumers.
    writeJson(io, plan, knownSecrets);
  } else {
    io.stdout.write(formatPlanHuman(plan, knownSecrets));
  }
  return plan.ok ? 0 : 1;
}
