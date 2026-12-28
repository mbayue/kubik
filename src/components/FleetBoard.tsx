import * as m from "motion/react-m";
import type { Doc } from "../../convex/_generated/dataModel";
import { DotReveal } from "@/components/DotReveal";
import { LineTile } from "@/components/LineTile";
import { formatHourlyUsd, formatMs } from "@/lib/numberFormat";
import {
  formatProviderStatusLabel,
  providerStatusColor,
} from "@/lib/runDisplay";

type ProviderId = Doc<"providers">["providerId"];

export interface FleetBoardProps {
  providers: ReadonlyArray<Doc<"providers">>;
  /** Eligible Providers in the order routing would try them. */
  candidateIds: ReadonlyArray<ProviderId>;
  /** Provider the next Run goes to, or the one running it now. */
  activeId: ProviderId | null;
  pinnedId: ProviderId | null;
  /** Rank numbers only mean something for the Failover chain. */
  showOrder: boolean;
  byokProviders: ReadonlyArray<ProviderId>;
  budgetTripped: boolean;
  onPin: (providerId: ProviderId | null) => void;
  onAddKey: () => void;
}

/**
 * The fleet as a wall of cells. The filled cell slides to wherever the next
 * Run goes, and picking a cell pins the next Run to that Provider.
 */
export function FleetBoard({
  providers,
  candidateIds,
  activeId,
  pinnedId,
  showOrder,
  byokProviders,
  budgetTripped,
  onPin,
  onAddKey,
}: FleetBoardProps) {
  const slowestMs = Math.max(
    1,
    ...providers.map((provider) => provider.medianBootMs),
  );

  return (
    <div className="relative">
      <ul aria-label="Providers" className="fleet-board">
        {providers.map((provider) => {
          const id = provider.providerId;
          const isByok = byokProviders.includes(id);
          const eligibleRank = candidateIds.indexOf(id);
          const isLocal = provider.kind === "local";
          const unconfigured = provider.status === "unconfigured" && !isByok;
          const capped = budgetTripped && !isByok && !isLocal;
          const needsKey = (unconfigured || capped) && !isLocal;
          const active = id === activeId;
          const pinned = id === pinnedId;
          const status = capped
            ? "Spend cap reached"
            : unconfigured
              ? "No shared key"
              : provider.status !== "healthy" &&
                  provider.status !== "unconfigured"
                ? formatProviderStatusLabel(provider.status)
                : isLocal
                  ? "Local container"
                  : isByok
                    ? "Your key"
                    : null;
          const rank =
            showOrder && eligibleRank >= 0 && !pinnedId
              ? `Tried ${eligibleRank === 0 ? "first" : `at position ${eligibleRank + 1}`}. `
              : "";
          return (
            <li key={id} className="relative">
              {active && (
                <m.span
                  layoutId="fleet-active"
                  aria-hidden="true"
                  className="absolute inset-0 rounded-[10px] bg-[var(--signal)]"
                  transition={{ type: "spring", stiffness: 320, damping: 34 }}
                />
              )}
              <button
                type="button"
                className="fleet-cell"
                data-active={active || undefined}
                aria-pressed={needsKey ? undefined : pinned}
                aria-label={
                  needsKey
                    ? `${provider.name}: ${status}. Add your key`
                    : `${pinned ? "Unpin" : "Pin runs to"} ${provider.name}. ${rank}${
                        status ? `${status}. ` : ""
                      }Boot ${formatMs(provider.medianBootMs)}, ${formatHourlyUsd(provider.hourlyUsd)}`
                }
                disabled={unconfigured && isLocal}
                onClick={() => {
                  if (needsKey) onAddKey();
                  else onPin(pinned ? null : id);
                }}
              >
                <span className="flex items-start justify-between gap-2">
                  <LineTile
                    providerId={id}
                    muted={eligibleRank < 0 && !active}
                  />
                  {needsKey ? (
                    <span className="text-[14px] font-medium underline underline-offset-4">
                      Add key
                    </span>
                  ) : (
                    <span className="fleet-cell-note text-[13px] tabular-nums">
                      {formatHourlyUsd(provider.hourlyUsd)}
                    </span>
                  )}
                </span>
                <span className="mt-auto block min-w-0">
                  <span className="block truncate text-[17px] leading-tight font-semibold tracking-[-0.01em]">
                    {provider.name}
                  </span>
                  <span
                    className="fleet-cell-note block min-h-[18px] truncate text-[13px] leading-snug"
                    style={
                      !active &&
                      !capped &&
                      !unconfigured &&
                      !isByok &&
                      provider.status !== "healthy"
                        ? { color: providerStatusColor(provider.status) }
                        : undefined
                    }
                  >
                    {[
                      pinned && "Pinned",
                      status ??
                        `${pinned ? "boots" : "Boots"} in ${formatMs(provider.medianBootMs)}`,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </span>
                </span>
                <span
                  aria-hidden="true"
                  className="fleet-cell-bar"
                  data-idle={needsKey || undefined}
                  style={{
                    width: `${Math.max(8, (provider.medianBootMs / slowestMs) * 100)}%`,
                  }}
                />
              </button>
            </li>
          );
        })}
      </ul>
      <DotReveal />
    </div>
  );
}
