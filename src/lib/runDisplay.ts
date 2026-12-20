import type { Doc } from "../../convex/_generated/dataModel";
import type { ByokProviderId } from "./byok";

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

/** Format a USD run cost to six decimal places for telemetry displays. */
export function formatUsd(costUsd: number): string {
  return `$${costUsd.toFixed(6)}`;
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

const REAL_BYOK_PROVIDERS: ReadonlySet<string> = new Set<ByokProviderId>([
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
]);

function isByokProviderId(
  providerId: Doc<"providers">["providerId"],
): providerId is ByokProviderId {
  return REAL_BYOK_PROVIDERS.has(providerId);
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
