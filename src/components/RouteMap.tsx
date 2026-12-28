import { useLayoutEffect, useRef, useState } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
import { LineTile } from "@/components/LineTile";
import { formatHourlyUsd, formatMs } from "@/lib/numberFormat";
import { getProviderLine } from "@/lib/providerLines";
import {
  buildRoutePaths,
  LINE_GAP,
  minDiagonalWidth,
} from "@/lib/routeMapGeometry";
import {
  formatProviderStatusLabel,
  providerStatusColor,
} from "@/lib/runDisplay";

type ProviderId = Doc<"providers">["providerId"];

const ROW_HEIGHT = 54;

export interface RouteMapProps {
  providers: ReadonlyArray<Doc<"providers">>;
  /** Eligible Providers in the order routing would try them. */
  candidateIds: ReadonlyArray<ProviderId>;
  /** Provider the next Run goes to, or the one running it now. */
  activeId: ProviderId | null;
  pinnedId: ProviderId | null;
  /** Rank numbers only mean something for the Failover chain. */
  showOrder: boolean;
  running: boolean;
  byokProviders: ReadonlyArray<ProviderId>;
  budgetTripped: boolean;
  onPin: (providerId: ProviderId | null) => void;
  onAddKey: () => void;
}

/**
 * Live transit map of the fleet. Every Provider is a stop on its own line, the
 * active route is drawn thick, and picking a stop pins the next Run to it.
 */
export function RouteMap({
  providers,
  candidateIds,
  activeId,
  pinnedId,
  showOrder,
  running,
  byokProviders,
  budgetTripped,
  onPin,
  onAddKey,
}: RouteMapProps) {
  const linesRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const element = linesRef.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const rowCount = providers.length;
  const mode =
    width >= minDiagonalWidth(rowCount, ROW_HEIGHT) ? "diagonal" : "stacked";
  const paths = buildRoutePaths({
    width,
    rowCount,
    rowHeight: ROW_HEIGHT,
    mode,
  });
  const height = rowCount * ROW_HEIGHT;
  const stacked = mode === "stacked";
  const activeIndex = providers.findIndex(
    (provider) => provider.providerId === activeId,
  );
  const activePath = activeIndex >= 0 ? paths[activeIndex] : null;
  const activeColor = getProviderLine(activeId).color;

  return (
    <div className="route-map">
      <div ref={linesRef} aria-hidden="true" style={{ height }}>
        {width > 0 && (
          <svg
            className="route-map-lines"
            viewBox={`0 0 ${width} ${height}`}
            width={width}
            height={height}
          >
            {providers.map((provider, index) => {
              const eligible = candidateIds.includes(provider.providerId);
              return (
                <path
                  key={provider.providerId}
                  className="route-line"
                  d={paths[index]}
                  stroke={
                    eligible
                      ? getProviderLine(provider.providerId).color
                      : "var(--core-track)"
                  }
                  strokeWidth={stacked ? 2 : eligible ? 4 : 2}
                  strokeDasharray={eligible ? undefined : "3 5"}
                />
              );
            })}
            {activePath && (
              <g key={`${activeId}-${mode}`}>
                <path
                  className="route-line"
                  d={activePath}
                  stroke="var(--core-surface)"
                  strokeWidth={stacked ? 10 : 18}
                />
                <path
                  className="route-line route-line-active"
                  pathLength={1}
                  d={activePath}
                  stroke={activeColor}
                  strokeWidth={stacked ? 6 : 12}
                />
              </g>
            )}
            {!stacked && (
              <rect
                x={-5}
                y={height / 2 - (rowCount * LINE_GAP) / 2 - 8}
                width={12}
                height={rowCount * LINE_GAP + 16}
                rx={6}
                fill="var(--core-surface)"
                stroke="var(--core-fg)"
                strokeWidth={4}
              />
            )}
            {running && activePath && (
              <rect
                className="route-car"
                x={-9}
                y={-9}
                fill="var(--signal)"
                stroke="var(--signal-ink)"
                strokeWidth={3}
                style={{ offsetPath: `path("${activePath}")` }}
              />
            )}
          </svg>
        )}
      </div>

      <ul aria-label="Providers">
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
            <li key={id}>
              <button
                type="button"
                className="route-stop"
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
                <LineTile
                  providerId={id}
                  size={active ? "lg" : undefined}
                  muted={eligibleRank < 0 && !active}
                />
                <span className="min-w-0">
                  <span
                    className={`route-stop-name truncate ${
                      needsKey ? "text-[var(--core-mute)]" : ""
                    }`}
                  >
                    {provider.name}
                  </span>
                  {(status || pinned) && (
                    <span
                      className="block truncate text-[13px] leading-tight font-medium"
                      style={{
                        color:
                          capped || unconfigured
                            ? "var(--core-mute)"
                            : provider.status === "healthy" || isByok
                              ? "var(--core-mute)"
                              : providerStatusColor(provider.status),
                      }}
                    >
                      {[pinned && "Pinned", status].filter(Boolean).join(", ")}
                    </span>
                  )}
                </span>
                {needsKey ? (
                  <span className="text-[14px] font-semibold underline underline-offset-4">
                    Add key
                  </span>
                ) : (
                  <span className="text-right text-[14px] leading-tight tabular-nums">
                    <span className="block font-semibold">
                      {formatMs(provider.medianBootMs)}
                    </span>
                    <span className="block text-[13px] text-[var(--core-mute)]">
                      {formatHourlyUsd(provider.hourlyUsd)}
                    </span>
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
