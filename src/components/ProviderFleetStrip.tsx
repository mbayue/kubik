import { useEffect, useState } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
import { Skeleton } from "@/components/ui/skeleton";
import { providerStatusColor } from "@/lib/runDisplay";

type ProviderId = Doc<"providers">["providerId"];
type FaultMode = Doc<"providers">["faultMode"];

export interface ProviderFleetStripProps {
  providers: Doc<"providers">[] | undefined;
  byokProviders?: ProviderId[];
  onToggleFault: (providerId: ProviderId, faultMode: FaultMode) => Promise<void>;
}

const FAULT_OPTIONS: ReadonlyArray<{ mode: FaultMode; label: string }> = [
  { mode: "none", label: "Normal" },
  { mode: "forceBootError", label: "Boot error" },
  { mode: "forceSlowBoot", label: "Slow boot" },
];

export function ProviderFleetStrip({
  providers,
  byokProviders,
  onToggleFault,
}: ProviderFleetStripProps) {
  const hasCooldown =
    providers?.some((provider) => provider.inCooldown) ?? false;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [pendingFaultId, setPendingFaultId] = useState<ProviderId | null>(null);
  const [actionError, setActionError] = useState<{
    providerId: ProviderId;
    message: string;
  } | null>(null);

  useEffect(() => {
    if (!hasCooldown) return;
    const immediate = window.setTimeout(() => {
      setNowMs(Date.now());
    }, 0);
    const interval = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(interval);
    };
  }, [hasCooldown]);

  async function handleToggleFault(
    providerId: ProviderId,
    faultMode: FaultMode,
  ) {
    setPendingFaultId(providerId);
    setActionError((prev) => (prev?.providerId === providerId ? null : prev));
    try {
      await onToggleFault(providerId, faultMode);
    } catch (error) {
      setActionError({
        providerId,
        message:
          error instanceof Error
            ? error.message
            : "Failed to update fault mode.",
      });
    } finally {
      setPendingFaultId((prev) => (prev === providerId ? null : prev));
    }
  }

  if (providers === undefined) {
    return (
      <section aria-label="Provider fleet loading" className="core-panel">
        <div className="core-panel-head">
          <h2 className="core-panel-title">Provider fleet</h2>
          <Skeleton className="h-4 w-28" />
        </div>
        <div className="grid grid-cols-1 gap-[1px] bg-[var(--core-line)] sm:grid-cols-2 lg:grid-cols-4">
          {[0, 1, 2, 3].map((slot) => (
            <div
              key={slot}
              className="flex flex-col gap-3 bg-[var(--core-surface)] p-4"
            >
              <Skeleton className="h-5 w-28" />
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-32" />
            </div>
          ))}
        </div>
      </section>
    );
  }

  if (providers.length === 0) {
    return (
      <section aria-label="Provider fleet" className="core-panel">
        <div className="core-panel-head">
          <h2 className="core-panel-title">Provider fleet</h2>
          <span className="font-mono text-[12px] text-[var(--core-mute)]">
            0 providers ready
          </span>
        </div>
        <div className="p-4 text-sm text-[var(--core-mute)]">
          Initializing provider catalog...
        </div>
      </section>
    );
  }

  const configuredCount = providers.filter(
    (provider) =>
      provider.status !== "unconfigured" ||
      Boolean(byokProviders?.includes(provider.providerId)),
  ).length;

  return (
    <section aria-label="Provider fleet" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
        <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
          {configuredCount}/{providers.length} providers ready
        </span>
      </div>

      <div className="grid grid-cols-1 gap-[1px] bg-[var(--core-line)] sm:grid-cols-2 lg:grid-cols-4">
        {providers.map((provider) => {
          const isByok = Boolean(byokProviders?.includes(provider.providerId));
          const displayStatus: Doc<"providers">["status"] =
            isByok && provider.status === "unconfigured"
              ? "healthy"
              : provider.status;
          const remainingSeconds =
            provider.inCooldown && provider.cooldownUntil !== null
              ? Math.max(0, Math.ceil((provider.cooldownUntil - nowMs) / 1000))
              : 0;
          const isFaultPending = pendingFaultId === provider.providerId;
          const providerError =
            actionError?.providerId === provider.providerId
              ? actionError.message
              : null;

          return (
            <div
              key={provider._id}
              className="flex flex-col gap-2.5 bg-[var(--core-surface)] p-4"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="text-[15px] font-semibold text-[var(--core-fg)]">
                    {provider.name}
                  </span>
                  <span className="font-mono text-[12px] text-[var(--core-mute)]">
                    {isByok ? "Cloud · BYOK" : "Cloud"}
                  </span>
                </div>
                <span
                  className="shrink-0 font-mono text-[12px] font-semibold capitalize"
                  style={{ color: providerStatusColor(displayStatus) }}
                >
                  {displayStatus}
                </span>
              </div>

              <div className="tabular-nums flex items-center justify-between font-mono text-[12px] text-[var(--core-mute)]">
                <span>Boot {provider.medianBootMs}ms</span>
                <span>${provider.hourlyUsd.toFixed(4)}/hr</span>
              </div>

              <div className="tabular-nums flex items-center justify-between font-mono text-[12px] text-[var(--core-mute)]">
                <span>Active leases: {provider.activeLeases}</span>
                <span>
                  {provider.defaultVcpu} vCPU · {provider.defaultMemoryGb} GB
                </span>
              </div>

              {provider.inCooldown && (
                <div
                  aria-label={`${provider.name} cooldown warning`}
                  className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3 py-2"
                >
                  <span
                    className="tabular-nums font-mono text-[12px] font-medium"
                    style={{ color: "var(--status-warn)" }}
                  >
                    Cooldown: {remainingSeconds}s remaining
                  </span>
                </div>
              )}

              {(displayStatus !== "unconfigured" ||
                provider.faultMode !== "none") && (
                <div className="mt-auto flex flex-col gap-2 border-t border-[var(--core-line)] pt-2.5">
                  <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                    Fault injection ($0 pre-call)
                  </span>
                  <div
                    role="group"
                    aria-label={`Fault injection for ${provider.name}`}
                    className="flex flex-wrap gap-1.5"
                  >
                    {FAULT_OPTIONS.map((option) => {
                      const active = provider.faultMode === option.mode;
                      return (
                        <button
                          key={option.mode}
                          type="button"
                          className="core-chip-btn"
                          data-tone={option.mode === "none" ? undefined : "danger"}
                          aria-pressed={active}
                          aria-label={`Set ${provider.name} fault mode to ${option.label}`}
                          disabled={isFaultPending}
                          onClick={() => {
                            if (!active) {
                              void handleToggleFault(
                                provider.providerId,
                                option.mode,
                              );
                            }
                          }}
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {providerError && (
                <p
                  role="alert"
                  className="text-xs"
                  style={{ color: "var(--status-err)" }}
                >
                  {providerError}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
