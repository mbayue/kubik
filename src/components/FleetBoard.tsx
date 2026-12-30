import * as m from "motion/react-m";
import type { Doc } from "../../convex/_generated/dataModel";
import { ProviderFlag } from "@/components/ProviderFlag";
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
  byokProviders: ReadonlyArray<ProviderId>;
  budgetTripped: boolean;
  onPin: (providerId: ProviderId | null) => void;
  onAddKey: () => void;
}

/**
 * The fleet as a timetable, in the order routing would try each Provider. Rows
 * trade places when the Routing Policy changes, and picking one pins the next
 * Run to that Provider.
 */
export function FleetBoard({
  providers,
  candidateIds,
  activeId,
  pinnedId,
  byokProviders,
  budgetTripped,
  onPin,
  onAddKey,
}: FleetBoardProps) {
  const position = (provider: Doc<"providers">) => {
    const index = candidateIds.indexOf(provider.providerId);
    return index < 0 ? candidateIds.length : index;
  };
  const ordered = [...providers].sort((a, b) => position(a) - position(b));

  return (
    <ul aria-label="Providers" className="timetable">
      {ordered.map((provider) => {
        const id = provider.providerId;
        const isByok = byokProviders.includes(id);
        const eligibleRank = candidateIds.indexOf(id);
        const isLocal = provider.kind === "local";
        const unconfigured = provider.status === "unconfigured" && !isByok;
        const capped = budgetTripped && !isByok && !isLocal;
        const needsKey = (unconfigured || capped) && !isLocal;
        const active = id === activeId;
        const pinned = id === pinnedId;
        const showRank = eligibleRank >= 0 && !pinnedId;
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
        const note = [pinned && "Pinned", active && !pinned && "Next", status]
          .filter(Boolean)
          .join(", ");
        const boot = formatMs(provider.medianBootMs);
        const rate = formatHourlyUsd(provider.hourlyUsd);
        const rank = showRank ? `Position ${eligibleRank + 1}. ` : "";
        return (
          <m.li
            key={id}
            layout="position"
            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
          >
            <button
              type="button"
              className="timetable-row"
              data-active={active || undefined}
              aria-pressed={needsKey ? undefined : pinned}
              aria-label={
                needsKey
                  ? `${provider.name}: ${status}. Add your key`
                  : `${pinned ? "Unpin" : "Pin runs to"} ${provider.name}. ${rank}${
                      status ? `${status}. ` : ""
                    }Boot ${boot}, ${rate}`
              }
              disabled={unconfigured && isLocal}
              onClick={() => {
                if (needsKey) onAddKey();
                else onPin(pinned ? null : id);
              }}
            >
              <span>{showRank ? eligibleRank + 1 : ""}</span>
              <ProviderFlag
                providerId={id}
                muted={eligibleRank < 0 && !active}
              />
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                <span className="timetable-name" translate="no">
                  {provider.name}
                </span>
                {note && (
                  <span
                    className="text-[15px] text-[var(--core-mute)]"
                    style={
                      !capped &&
                      !unconfigured &&
                      !isByok &&
                      provider.status !== "healthy"
                        ? { color: providerStatusColor(provider.status) }
                        : undefined
                    }
                  >
                    {note}
                  </span>
                )}
              </span>
              {needsKey ? (
                <span className="font-medium underline underline-offset-4 sm:col-span-2">
                  Add key
                </span>
              ) : (
                <>
                  <span>{boot}</span>
                  <span>{rate}</span>
                </>
              )}
            </button>
          </m.li>
        );
      })}
    </ul>
  );
}
