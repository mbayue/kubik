import { useEffect, useId, useRef, useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import { EmptyState, ProviderFleetSkeleton } from "@/components/AsyncStates";
import { ProviderFlag } from "@/components/ProviderFlag";
import { getRovingIndex } from "@/lib/keyboard";
import {
  formatHourlyUsd,
  formatMs,
  formatNumber,
  NBSP,
} from "@/lib/numberFormat";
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
  onSelect: (mode: FaultMode) => void;
}

/** Normal / Boot error / Slow boot chips for one Provider. */
function FaultModeGroup({
  providerName,
  faultMode,
  pending,
  descriptionId,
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
      className="flex flex-wrap gap-1.5"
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
            data-surface="paper"
            data-size="sm"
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
  const detailsIdPrefix = useId();
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [pendingFaultId, setPendingFaultId] = useState<ProviderId | null>(null);
  const [openId, setOpenId] = useState<ProviderId | null>(null);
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
    (provider) => getDisplayStatus(provider, byokProviders) !== "unconfigured",
  ).length;

  return (
    <section aria-label="Provider fleet" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
        <span className="text-[13px] tabular-nums text-[var(--core-mute)]">
          {configuredCount}/{providers.length} ready
        </span>
      </div>

      <ul className="flex flex-col px-2 pb-2">
        {providers.map((provider) => {
          const id = provider.providerId;
          const isByok = Boolean(byokProviders?.includes(id));
          const displayStatus = getDisplayStatus(provider, byokProviders);
          const unconfigured = displayStatus === "unconfigured";
          const remainingSeconds =
            provider.inCooldown && provider.cooldownUntil !== null
              ? Math.max(0, Math.ceil((provider.cooldownUntil - nowMs) / 1000))
              : 0;
          const fault = FAULT_OPTIONS.find(
            (option) =>
              option.mode === provider.faultMode && option.mode !== "none",
          );
          const open = openId === id;
          const detailsId = `${detailsIdPrefix}-${id}`;
          const providerError =
            actionError?.providerId === id ? actionError.message : null;
          const meta = [
            provider.kind === "local" && "Local container",
            isByok && "Your key",
          ]
            .filter(Boolean)
            .join(", ");

          return (
            <li key={provider._id}>
              {/* One live region stays mounted per Provider and only its text changes, so entering cooldown is announced reliably. */}
              <span role="status" className="sr-only">
                {provider.inCooldown ? `${provider.name} is in cooldown.` : ""}
              </span>
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailsId}
                onClick={() => {
                  setOpenId(open ? null : id);
                }}
                className="grid min-h-12 w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-2.5 rounded-[4px] px-2 py-1.5 text-left transition-colors hover:bg-[var(--core-selected)]"
              >
                <ProviderFlag providerId={id} muted={unconfigured} />
                <span className="min-w-0">
                  <span
                    className={`block truncate text-[15px] leading-tight font-semibold ${
                      unconfigured ? "text-[var(--core-mute)]" : ""
                    }`}
                    translate="no"
                  >
                    {provider.name}
                  </span>
                  <span className="block truncate text-[13px] leading-tight font-medium text-[var(--core-mute)]">
                    {fault ? (
                      <span style={{ color: "var(--status-err)" }}>
                        Test fault: {fault.label}
                      </span>
                    ) : provider.inCooldown ? (
                      <span
                        className="tabular-nums"
                        style={{ color: "var(--status-warn)" }}
                      >
                        Cooldown
                        <span aria-hidden="true">
                          , {remainingSeconds}
                          {NBSP}s left
                        </span>
                      </span>
                    ) : (
                      <span
                        style={{ color: providerStatusColor(displayStatus) }}
                      >
                        {formatProviderStatusLabel(displayStatus)}
                      </span>
                    )}
                    {meta && `, ${meta}`}
                  </span>
                </span>
                <span className="text-right text-[13px] leading-tight tabular-nums">
                  <span className="block font-semibold">
                    {formatMs(provider.medianBootMs)}
                  </span>
                  <span className="block text-[var(--core-mute)]">
                    {formatHourlyUsd(provider.hourlyUsd)}
                  </span>
                </span>
                <ChevronDownIcon
                  className={`h-4 w-4 text-[var(--core-mute)] transition-transform duration-150 ${
                    open ? "rotate-180" : ""
                  }`}
                  aria-hidden="true"
                />
              </button>

              <div
                id={detailsId}
                hidden={!open}
                className="mb-2 rounded-[4px] bg-[var(--core-paper)] p-3 text-[14px]"
              >
                <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 tabular-nums">
                  <dt className="text-[var(--core-mute)]">Active leases</dt>
                  <dd>{formatNumber(provider.activeLeases)}</dd>
                  <dt className="text-[var(--core-mute)]">Sizes</dt>
                  <dd>
                    {(
                      formatProviderSizeRange(id) ?? "Default size only"
                    ).replace(/^Sizes: /, "")}
                    <span className="block text-[13px] text-[var(--core-mute)]">
                      {formatProviderSizeDetails(id) ??
                        `Default: ${formatResources({ vcpu: provider.defaultVcpu, memoryGb: provider.defaultMemoryGb })}.`}
                    </span>
                  </dd>
                </dl>

                {(!unconfigured || provider.faultMode !== "none") && (
                  <div className="mt-3 flex flex-col gap-2">
                    <p>
                      <span className="font-semibold">Test failover.</span>{" "}
                      <span
                        id={`${detailsId}-cost`}
                        className="text-[var(--core-mute)]"
                      >
                        No sandbox cost.
                      </span>
                    </p>
                    <FaultModeGroup
                      providerName={provider.name}
                      faultMode={provider.faultMode}
                      pending={pendingFaultId === id}
                      descriptionId={`${detailsId}-cost`}
                      onSelect={(mode) => {
                        void handleToggleFault(id, mode);
                      }}
                    />
                  </div>
                )}
                {unconfigured && provider.kind !== "local" && onOpenByok && (
                  <button
                    type="button"
                    className="core-btn-secondary mt-3"
                    data-size="sm"
                    onClick={onOpenByok}
                  >
                    Add your key
                  </button>
                )}
                {providerError && (
                  <p
                    role="alert"
                    className="mt-2 text-[13px]"
                    style={{ color: "var(--status-err)" }}
                  >
                    {providerError}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
