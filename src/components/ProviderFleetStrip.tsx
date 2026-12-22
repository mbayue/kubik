import { useEffect, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import { EmptyState, ProviderFleetSkeleton } from "@/components/AsyncStates";
import { providerStatusColor } from "@/lib/runDisplay";
import {
  formatProviderSizeDetails,
  formatProviderSizeRange,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];
type FaultMode = Doc<"providers">["faultMode"];

export interface ProviderFleetStripProps {
  providers: Doc<"providers">[] | undefined;
  byokProviders?: ProviderId[];
  onToggleFault: (
    providerId: ProviderId,
    faultMode: FaultMode,
  ) => Promise<void>;
  onOpenByok?: () => void;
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
  onOpenByok,
}: ProviderFleetStripProps) {
  const hasCooldown =
    providers?.some((provider) => provider.inCooldown) ?? false;
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [pendingFaultId, setPendingFaultId] = useState<ProviderId | null>(null);
  const [mobileFailoverOpen, setMobileFailoverOpen] = useState(false);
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
    return <ProviderFleetSkeleton />;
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
        <EmptyState
          title="No providers configured yet"
          description="No Providers are set up on this deployment. Add your own Provider keys (BYOK) to run commands."
          actionLabel={onOpenByok ? "Provider keys (BYOK)" : undefined}
          onAction={onOpenByok}
          className="flex flex-col items-start gap-2 p-5"
        />
      </section>
    );
  }

  const configuredCount = providers.filter(
    (provider) =>
      provider.status !== "unconfigured" ||
      Boolean(byokProviders?.includes(provider.providerId)),
  ).length;
  const activeFaultCount = providers.filter(
    (provider) => provider.faultMode !== "none",
  ).length;
  const failoverProviders = providers.filter((provider) => {
    const isByok = Boolean(byokProviders?.includes(provider.providerId));
    const displayStatus =
      isByok && provider.status === "unconfigured"
        ? "healthy"
        : provider.status;
    return displayStatus !== "unconfigured" || provider.faultMode !== "none";
  });

  return (
    <section aria-label="Provider fleet" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
        <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
          {configuredCount}/{providers.length} providers ready
        </span>
      </div>

      <div className="-mr-px -mb-px grid grid-cols-1 md:grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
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
              className="flex flex-col gap-2 px-3.5 py-2.5 shadow-[inset_-1px_-1px_0_var(--core-line)] md:gap-2.5 md:p-4"
            >
              <div className="flex items-center justify-between gap-2 md:items-start">
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-[15px] font-semibold text-[var(--core-fg)]">
                    {provider.name}
                  </span>
                  {isByok && (
                    <span className="font-mono text-[12px] text-[var(--core-mute)]">
                      BYOK
                    </span>
                  )}
                  <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)] md:hidden">
                    {provider.medianBootMs}ms · ${provider.hourlyUsd.toFixed(4)}
                    /hr
                  </span>
                </div>
                <span
                  className="shrink-0 font-mono text-[12px] font-semibold capitalize"
                  style={{ color: providerStatusColor(displayStatus) }}
                >
                  {displayStatus}
                </span>
              </div>

              <div className="tabular-nums hidden items-center justify-between font-mono text-[12px] text-[var(--core-mute)] md:flex">
                <span>Boot {provider.medianBootMs}ms</span>
                <span>${provider.hourlyUsd.toFixed(4)}/hr</span>
              </div>

              <div className="tabular-nums hidden flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-mono text-[12px] text-[var(--core-mute)] md:flex">
                <span>Active leases: {provider.activeLeases}</span>
                <span
                  title={
                    formatProviderSizeDetails(provider.providerId) ??
                    `Default: ${provider.defaultVcpu} vCPU / ${provider.defaultMemoryGb} GB.`
                  }
                >
                  {formatProviderSizeRange(provider.providerId) ??
                    "Default size"}
                </span>
              </div>

              {provider.inCooldown && (
                <div
                  role="status"
                  aria-label={`${provider.name} cooldown warning`}
                  className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--core-paper)] px-3 py-2"
                >
                  <span className="sr-only">
                    {provider.name} is in cooldown.
                  </span>
                  <span
                    aria-hidden="true"
                    className="tabular-nums font-mono text-[12px] font-medium"
                    style={{ color: "var(--status-warn)" }}
                  >
                    Cooldown: {remainingSeconds}s remaining
                  </span>
                </div>
              )}

              {(displayStatus !== "unconfigured" ||
                provider.faultMode !== "none") && (
                <div className="mt-auto hidden flex-col gap-2 border-t border-[var(--core-line)] pt-2.5 md:flex">
                  <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                    Test failover (no sandbox cost)
                  </span>
                  <div
                    role="group"
                    aria-label={`Test failover for ${provider.name}`}
                    aria-busy={isFaultPending}
                    className="flex flex-wrap gap-1.5"
                  >
                    {FAULT_OPTIONS.map((option) => {
                      const active = provider.faultMode === option.mode;
                      return (
                        <button
                          key={option.mode}
                          type="button"
                          className="core-chip-btn"
                          data-tone={
                            option.mode === "none" ? undefined : "danger"
                          }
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

      {failoverProviders.length > 0 && (
        <div className="border-t border-[var(--core-line)] md:hidden">
          <button
            type="button"
            aria-expanded={mobileFailoverOpen}
            onClick={() => {
              setMobileFailoverOpen((open) => !open);
            }}
            className="flex min-h-11 w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-[13px] font-medium text-[var(--core-fg)] transition-colors hover:bg-[var(--core-paper)]/60"
          >
            <span className="flex items-center gap-2">
              <span>Test failover</span>
              {activeFaultCount > 0 && (
                <span
                  className="font-mono text-[12px] font-semibold"
                  style={{ color: "var(--status-err)" }}
                >
                  ({activeFaultCount} active)
                </span>
              )}
            </span>
            <ChevronDownIcon
              className={`h-4 w-4 shrink-0 text-[var(--core-mute)] transition-transform duration-150 ${
                mobileFailoverOpen ? "rotate-180" : ""
              }`}
              aria-hidden="true"
            />
          </button>

          {mobileFailoverOpen && (
            <div className="divide-y divide-[var(--core-line)] border-t border-[var(--core-line)] px-3.5 pb-3">
              {failoverProviders.map((provider) => {
                const isFaultPending = pendingFaultId === provider.providerId;
                return (
                  <div
                    key={provider._id}
                    className="flex flex-col gap-2 py-2.5"
                  >
                    <span className="text-[13px] font-semibold text-[var(--core-fg)]">
                      {provider.name}
                    </span>
                    <div
                      role="group"
                      aria-label={`Test failover for ${provider.name}`}
                      aria-busy={isFaultPending}
                      className="flex flex-wrap gap-1.5"
                    >
                      {FAULT_OPTIONS.map((option) => {
                        const active = provider.faultMode === option.mode;
                        return (
                          <button
                            key={option.mode}
                            type="button"
                            className="core-chip-btn"
                            data-tone={
                              option.mode === "none" ? undefined : "danger"
                            }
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
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
