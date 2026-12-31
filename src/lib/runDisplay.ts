import { PROVIDER_BYOK_SPECS } from "@kubik-dev/sdk/byok";
import type { Doc } from "../../convex/_generated/dataModel";
import type { ProviderPreviewAccess } from "../../packages/sdk/src/providers/adapter";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import type { ByokProviderId } from "./byok";
import { formatProviderName } from "./routingLabels";
import { formatSeconds, formatUsd, NBSP } from "./numberFormat";

export { formatSeconds, formatUsd };

/** Return the CSS variable representing the color for a run status on card surfaces. */
export function runStatusColor(status: Doc<"runs">["status"]): string {
  switch (status) {
    case "succeeded":
      return "var(--status-ok)";
    case "booting":
    case "running":
      return "var(--status-warn)";
    case "failed":
    case "killed":
    case "timed_out":
      return "var(--status-err)";
    case "queued":
      return "var(--muted-foreground)";
  }
}

/** Return a high-contrast CSS variable for run status rendered inside dark terminal containers. */
export function terminalStatusColor(status: Doc<"runs">["status"]): string {
  switch (status) {
    case "succeeded":
      return "var(--terminal-ok)";
    case "booting":
    case "running":
      return "var(--terminal-warn)";
    case "failed":
    case "killed":
    case "timed_out":
      return "var(--terminal-err)";
    case "queued":
      return "var(--terminal-muted)";
  }
}

/** Return the CSS variable representing the color for a provider health status. */
export function providerStatusColor(
  status: Doc<"providers">["status"],
): string {
  switch (status) {
    case "healthy":
      return "var(--status-ok)";
    case "degraded":
    case "cooldown":
      return "var(--status-warn)";
    case "unconfigured":
      return "var(--muted-foreground)";
  }
}

/** Return the CSS variable representing the color for a sandbox lease status. */
export function leaseStatusColor(
  status: Doc<"sandboxLeases">["status"],
): string {
  switch (status) {
    case "active":
      return "var(--status-warn)";
    case "released":
      return "var(--status-ok)";
    case "killed":
    case "reaped":
      return "var(--status-err)";
  }
}

/** Return the CSS variable representing the color for a run log stream. */
export function logStreamColor(stream: Doc<"runLogs">["stream"]): string {
  switch (stream) {
    case "system":
      return "var(--terminal-muted)";
    case "stdout":
      return "var(--terminal-fg)";
    case "stderr":
      return "var(--terminal-err)";
  }
}

/** Return whether a run status is currently queued or executing. */
export function isActiveRunStatus(status: Doc<"runs">["status"]): boolean {
  return status === "queued" || status === "booting" || status === "running";
}

/** Format a human-readable label for a stateful session status. */
export function formatSessionStatusLabel(
  status: Doc<"sessions">["status"],
  failureClass: Doc<"sessions">["failureClass"],
): string {
  if (status === "timed_out" && failureClass === null) {
    return "TTL expired";
  }
  return status.replace("_", " ");
}

/** Return the CSS variable representing the color for a stateful session status. */
export function sessionStatusColor(
  status: Doc<"sessions">["status"],
  failureClass?: Doc<"sessions">["failureClass"],
): string {
  switch (status) {
    case "ready":
      return "var(--status-ok)";
    case "queued":
    case "booting":
    case "closing":
      return "var(--status-warn)";
    case "closed":
      return "var(--core-mute)";
    case "timed_out":
      return failureClass === null ? "var(--status-warn)" : "var(--status-err)";
    case "failed":
    case "killed":
      return "var(--status-err)";
  }
}

/** Return whether a session status represents an active/open lease. */
export function isActiveSessionStatus(
  status: Doc<"sessions">["status"],
): boolean {
  return (
    status === "queued" ||
    status === "booting" ||
    status === "ready" ||
    status === "closing"
  );
}

/** Display a Session's sandbox reference, or a state-aware placeholder when none exists yet. */
export function formatSessionSandboxRef(
  sandboxRef: string | null,
  status: Doc<"sessions">["status"],
): string {
  if (sandboxRef) {
    return sandboxRef;
  }
  return isActiveSessionStatus(status)
    ? "provisioning sandbox…"
    : "No sandbox created";
}

/** Label a Session's sandbox lease: its status, "pending" while still open, or "none" once ended without one. */
export function formatSessionLeaseLabel(
  leaseStatus: Doc<"sandboxLeases">["status"] | undefined,
  sessionStatus: Doc<"sessions">["status"],
): string {
  if (leaseStatus) {
    return leaseStatus;
  }
  return isActiveSessionStatus(sessionStatus) ? "pending" : "none";
}

/** Format a boot duration in seconds (for example 1962 -> "~2.0 s boot"). */
export function formatBootDurationSeconds(
  bootMs: number,
  locale?: string,
): string {
  return `~${formatSeconds(bootMs, { locale })} boot`;
}

/** Plain label for a Run, Attempt or Session failure class. */
export function formatFailureClassLabel(
  failureClass: NonNullable<Doc<"runs">["failureClass"]>,
): string {
  switch (failureClass) {
    case "command":
      return "Command failed";
    case "setup":
      return "Setup failed";
    case "infra":
      return "Provider failure";
  }
}

/** Readable label for a Provider health status. */
export function formatProviderStatusLabel(
  status: Doc<"providers">["status"],
): string {
  switch (status) {
    case "healthy":
      return "Healthy";
    case "degraded":
      return "Degraded";
    case "cooldown":
      return "Cooldown";
    case "unconfigured":
      return "Unconfigured";
  }
}

/** Fewest Providers a Race can run on. */
export const MIN_RACE_PROVIDERS = 2;

/** Most Providers a Race can run on. */
export const MAX_RACE_PROVIDERS = 4;

/** Explain why a Race Provider chip is disabled, or null when toggleable. */
export function getRaceProviderDisabledReason(args: {
  isUnconfigured: boolean;
  isBudgetLocked: boolean;
  sizeBlockReason: string | null;
  isSelected: boolean;
  selectedCount: number;
}): string | null {
  if (args.isUnconfigured) {
    return "Unconfigured";
  }
  if (args.isBudgetLocked) {
    return "Budget cap reached";
  }
  if (args.sizeBlockReason !== null) {
    return args.sizeBlockReason;
  }
  if (!args.isSelected && args.selectedCount >= MAX_RACE_PROVIDERS) {
    return `${MAX_RACE_PROVIDERS} of ${MAX_RACE_PROVIDERS} selected`;
  }
  return null;
}

/**
 * Format a Session's TTL for the Sessions feed and inspector strip, for
 * example "TTL 2m". TTLs under a minute show seconds ("TTL 45s").
 */
export function formatSessionTtlLabel(ttlSeconds: number): string {
  return ttlSeconds < 60
    ? `TTL${NBSP}${Math.round(ttlSeconds)}s`
    : `TTL${NBSP}${Math.round(ttlSeconds / 60)}m`;
}

/**
 * Format a Session's cost for the inspector header. An unsettled cost is an
 * estimate and gets a "~" marker ("Cost: ~$0.000293").
 */
export function formatSessionCostLabel(
  costUsd: number,
  costSettled: boolean,
  locale?: string,
): string {
  return `Cost:${NBSP}${costSettled ? "" : "~"}${formatUsd(costUsd, 6, locale)}`;
}

/** Explain where a Session's displayed cost comes from, for its tooltip. */
export function formatSessionCostTitle(costSettled: boolean): string {
  return costSettled
    ? "Settled from the Provider's usage report"
    : "Estimated from Kubik's price table";
}

/** Format remaining milliseconds as a readable TTL countdown string. */
export function formatCountdownMs(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return "Expired";
  }
  const totalSec = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  }
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

const REAL_BYOK_PROVIDERS: ReadonlySet<string> = new Set(
  PROVIDER_BYOK_SPECS.map((spec) => spec.providerId),
);

function isByokProviderId(
  providerId: Doc<"providers">["providerId"],
): providerId is ByokProviderId {
  return REAL_BYOK_PROVIDERS.has(providerId);
}

/**
 * The Provider's Preview URL access modes from the Provider catalog: what an
 * `auto` request resolves to and whether each access is actually served.
 * Null when the Provider serves no Preview URLs.
 */
export function getProviderPreviewAccess(
  provider: ByokProviderId,
): ProviderPreviewAccess | null {
  return PROVIDER_CATALOG_BY_ID.get(provider)?.preview ?? null;
}

/** Providers whose Preview URLs are signed only (explicit public access is unsupported). */
export function isSignedOnlyPreviewProvider(provider: ByokProviderId): boolean {
  const preview = getProviderPreviewAccess(provider);
  return preview !== null && !preview.public;
}

/**
 * The access hint under the Preview URL form, from the Provider catalog: the
 * access the Provider cannot serve, what `auto` resolves to, or null when the
 * requested access needs no explanation.
 */
export function getPreviewAccessHint(
  provider: ByokProviderId,
  access: "auto" | "signed" | "public",
): string | null {
  const preview = getProviderPreviewAccess(provider);
  if (preview === null) {
    return null;
  }
  const name = formatProviderName(provider);
  if (access === "signed" && !preview.signed) {
    return `${name} Preview URLs are public only.`;
  }
  if (access === "auto" && preview.auto === "public") {
    return `Auto uses public access on ${name}.`;
  }
  if (!preview.public) {
    return `${name} Preview URLs use signed access.`;
  }
  return null;
}

/** Return whether the target provider should execute using session BYOK keys. */
export function isByokTarget(
  targetProvider: Doc<"providers">["providerId"] | null,
  byokProviders: ReadonlyArray<ByokProviderId>,
): boolean {
  return (
    targetProvider !== null &&
    isByokProviderId(targetProvider) &&
    byokProviders.includes(targetProvider)
  );
}

/** Return the active routing target or primary fallback when BYOK can unlock a chain. */
export function hasEligibleByokExecution(
  targetProvider: Doc<"providers">["providerId"] | null,
  candidateProviders: ReadonlyArray<Doc<"providers">["providerId"]> | undefined,
  byokProviders: ReadonlyArray<ByokProviderId>,
): boolean {
  if (isByokTarget(targetProvider, byokProviders)) {
    return true;
  }
  if (!targetProvider && candidateProviders) {
    return candidateProviders.some((id) => isByokTarget(id, byokProviders));
  }
  return false;
}

/** Derive the Convex HTTP Actions base URL from Vite client environment settings. */
export function getConvexHttpBaseUrl(): string {
  const siteUrl = import.meta.env.VITE_CONVEX_SITE_URL;
  if (siteUrl) {
    return siteUrl;
  }
  const convexUrl = import.meta.env.VITE_CONVEX_URL;
  if (convexUrl?.includes(".convex.cloud")) {
    return convexUrl.replace(".convex.cloud", ".convex.site");
  }
  return "https://<your-deployment>.convex.site";
}
