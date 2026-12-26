import { useEffect, useId, useRef, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import { EmptyState, ProviderFleetSkeleton } from "@/components/AsyncStates";
import { getRovingIndex } from "@/lib/keyboard";
import { formatHourlyUsd, formatMs } from "@/lib/numberFormat";
import {
  formatProviderStatusLabel,
  providerStatusColor,
} from "@/lib/runDisplay";
import {
  formatProviderSizeDetails,
  formatProviderSizeRange,
  formatResources,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];
type FaultMode = Doc<"providers">["faultMode"];
type ProviderStatus = Doc<"providers">["status"];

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

/** A Provider unlocked by the visitor's BYOK key shows as healthy even when shared keys are unconfigured. */
function getDisplayStatus(
  provider: Doc<"providers">,
  byokProviders: ProviderId[] | undefined,
): ProviderStatus {
  const isByok = Boolean(byokProviders?.includes(provider.providerId));
  return isByok && provider.status === "unconfigured"
    ? "healthy"
    : provider.status;
}

interface FaultModeGroupProps {
  providerName: string;
  faultMode: FaultMode;
  pending: boolean;
  descriptionId: string;
  /** Compact chips sit on one row in a wide fleet card and wrap instead of overflowing a narrow one. */
  compact?: boolean;
  onSelect: (mode: FaultMode) => void;
}

/** Normal / Boot error / Slow boot chips for one Provider, shared by the desktop cards and the mobile disclosure. */
function FaultModeGroup({
  providerName,
  faultMode,
  pending,
  descriptionId,
  compact = false,
  onSelect,
}: FaultModeGroupProps) {
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const checkedIndex = Math.max(
    0,
    FAULT_OPTIONS.findIndex((option) => option.mode === faultMode),
  );

  function handleKeyDown(
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    const nextIndex = getRovingIndex(event.key, index, FAULT_OPTIONS.length);
    if (nextIndex === null) return;
    event.preventDefault();
    optionRefs.current[nextIndex]?.focus();
    if (!pending && nextIndex !== checkedIndex) {
      onSelect(FAULT_OPTIONS[nextIndex].mode);
    }
  }

  return (
    <div
      role="radiogroup"
      aria-label={`Test failover for ${providerName}`}
      aria-describedby={descriptionId}
      aria-busy={pending}
      className={compact ? "flex flex-wrap gap-1" : "flex flex-wrap gap-1.5"}
    >
      {FAULT_OPTIONS.map((option, index) => {
        const active = index === checkedIndex;
        // aria-disabled instead of disabled while saving, so focus stays on the chip during arrow-key moves.
        return (
          <button
            key={option.mode}
            ref={(element) => {
              optionRefs.current[index] = element;
            }}
            type="button"
            role="radio"
            className="core-chip-btn whitespace-nowrap"
            data-size={compact ? "sm" : undefined}
            data-tone={option.mode === "none" ? undefined : "danger"}
            aria-checked={active}
            aria-disabled={pending || undefined}
            tabIndex={active ? 0 : -1}
            onKeyDown={(event) => {
              handleKeyDown(event, index);
            }}
            onClick={() => {
              if (!active && !pending) {
                onSelect(option.mode);
              }
            }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

export function ProviderFleetStrip({
  providers,
  byokProviders,
  onToggleFault,
  onOpenByok,
}: ProviderFleetStripProps) {
  const hasCooldown =
    providers?.some((provider) => provider.inCooldown) ?? false;
  const failoverPanelId = useId();
  const failoverDescriptionId = useId();
  const sizeDetailsIdPrefix = useId();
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
        </div>
        <EmptyState
          title="No Providers are set up on this deployment"
          description="Add your own Provider keys (BYOK) to run commands."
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
  const failoverProviders = providers.filter(
    (provider) =>
      getDisplayStatus(provider, byokProviders) !== "unconfigured" ||
      provider.faultMode !== "none",
  );

  return (
    <section aria-label="Provider fleet" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
        <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
          {configuredCount}/{providers.length} providers ready
        </span>
      </div>
      <span id={failoverDescriptionId} className="sr-only">
        No sandbox cost.
      </span>

      {/* md (768px) is the console's mobile layout breakpoint, matching MissionControl's order-* switch. The 44px tap-target rule in index.css follows sm (640px). */}
      <div className="-mr-px -mb-px grid grid-cols-1 md:grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
        {providers.map((provider) => {
          const isByok = Boolean(byokProviders?.includes(provider.providerId));
          const displayStatus = getDisplayStatus(provider, byokProviders);
          const remainingSeconds =
            provider.inCooldown && provider.cooldownUntil !== null
              ? Math.max(0, Math.ceil((provider.cooldownUntil - nowMs) / 1000))
              : 0;
          const isFaultPending = pendingFaultId === provider.providerId;
          const sizeDetailsId = `${sizeDetailsIdPrefix}-${provider.providerId}`;
          const sizeDetails =
            formatProviderSizeDetails(provider.providerId) ??
            `Default: ${formatResources({ vcpu: provider.defaultVcpu, memoryGb: provider.defaultMemoryGb })}.`;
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
                  {provider.kind === "local" && (
                    <span
                      className="font-mono text-[12px] text-[var(--core-mute)]"
                      title="Shares the host kernel"
                    >
                      Local container
                    </span>
                  )}
                  {isByok && (
                    <span className="font-mono text-[12px] text-[var(--core-mute)]">
                      BYOK
                    </span>
                  )}
                  <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)] md:hidden">
                    {formatMs(provider.medianBootMs)} ·{" "}
                    {formatHourlyUsd(provider.hourlyUsd)}
                  </span>
                </div>
                <span
                  className="shrink-0 font-mono text-[12px] font-semibold"
                  style={{ color: providerStatusColor(displayStatus) }}
                >
                  {formatProviderStatusLabel(displayStatus)}
                </span>
              </div>

              <div className="tabular-nums hidden items-center justify-between font-mono text-[12px] text-[var(--core-mute)] md:flex">
                <span>Boot {formatMs(provider.medianBootMs)}</span>
                <span>{formatHourlyUsd(provider.hourlyUsd)}</span>
              </div>

              <div className="tabular-nums hidden flex-wrap items-center justify-between gap-x-2 gap-y-0.5 font-mono text-[12px] text-[var(--core-mute)] md:flex">
                <span>Active leases: {provider.activeLeases}</span>
                <span title={sizeDetails} aria-describedby={sizeDetailsId}>
                  {formatProviderSizeRange(provider.providerId) ??
                    "Default size"}
                </span>
                <span id={sizeDetailsId} className="sr-only">
                  {sizeDetails}
                </span>
              </div>

              {/* One live region stays mounted per Provider and only its text changes, so entering cooldown is announced reliably. */}
              <span role="status" className="sr-only">
                {provider.inCooldown ? `${provider.name} is in cooldown.` : ""}
              </span>
              {provider.inCooldown && (
                <div className="flex items-center justify-between gap-2 rounded-[6px] bg-[var(--core-paper)] px-3 py-2">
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
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                      Test failover
                    </span>
                    <span
                      aria-hidden="true"
                      className="font-mono text-[11px] text-[var(--core-mute)]"
                    >
                      No sandbox cost
                    </span>
                  </div>
                  <FaultModeGroup
                    providerName={provider.name}
                    faultMode={provider.faultMode}
                    pending={isFaultPending}
                    descriptionId={failoverDescriptionId}
                    compact
                    onSelect={(mode) => {
                      void handleToggleFault(provider.providerId, mode);
                    }}
                  />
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
            aria-controls={failoverPanelId}
            onClick={() => {
              setMobileFailoverOpen((open) => !open);
            }}
            className="flex min-h-11 w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-[13px] font-medium text-[var(--core-fg)] transition-colors hover:bg-[var(--core-paper)]/60"
          >
            <span className="flex items-center gap-2">
              <span>Test failover</span>
              <span className="text-[12px] font-normal text-[var(--core-mute)]">
                (no sandbox cost)
              </span>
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

          <div
            id={failoverPanelId}
            hidden={!mobileFailoverOpen}
            className="divide-y divide-[var(--core-line)] border-t border-[var(--core-line)] px-3.5 pb-3"
          >
            {failoverProviders.map((provider) => (
              <div key={provider._id} className="flex flex-col gap-2 py-2.5">
                <span className="text-[13px] font-semibold text-[var(--core-fg)]">
                  {provider.name}
                </span>
                <FaultModeGroup
                  providerName={provider.name}
                  faultMode={provider.faultMode}
                  pending={pendingFaultId === provider.providerId}
                  descriptionId={failoverDescriptionId}
                  onSelect={(mode) => {
                    void handleToggleFault(provider.providerId, mode);
                  }}
                />
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
