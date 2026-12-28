import type { Doc } from "../../convex/_generated/dataModel";
import { LineTile } from "@/components/LineTile";
import { Badge } from "@/components/ui/badge";
import { formatMs } from "@/lib/numberFormat";
import { lineColorStyle } from "@/lib/providerLines";
import { buildTimeTicks } from "@/lib/raceScale";
import { formatRunProviderLabel } from "@/lib/routingLabels";
import { formatUsd, runStatusColor } from "@/lib/runDisplay";

export interface RaceTrackRun {
  _id: string;
  selectedProvider: Doc<"runs">["selectedProvider"];
  pinnedProvider: Doc<"runs">["pinnedProvider"];
  status: Doc<"runs">["status"];
  bootMs: number;
  execMs: number;
  costUsd: number;
}

export interface RaceTracksProps {
  runs: ReadonlyArray<RaceTrackRun>;
  /** Winners are passed only once the Race has completed. */
  fastestRunId: string | null;
  cheapestRunId: string | null;
}

/** Every lane of a Race on one shared time axis: hatched while booting, solid while the command runs. */
export function RaceTracks({
  runs,
  fastestRunId,
  cheapestRunId,
}: RaceTracksProps) {
  const maxMs = Math.max(1, ...runs.map((run) => run.bootMs + run.execMs));
  const ticks = buildTimeTicks(maxMs);

  return (
    <div className="flex flex-col">
      <ul className="flex flex-col gap-4 md:gap-0">
        {runs.map((run) => {
          const providerId = run.selectedProvider ?? run.pinnedProvider;
          const name = formatRunProviderLabel(providerId);
          const totalMs = run.bootMs + run.execMs;
          const succeeded = run.status === "succeeded";
          return (
            <li
              key={run._id}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 md:grid-cols-[11rem_minmax(0,1fr)_13rem]"
              style={lineColorStyle(providerId)}
            >
              <div className="flex min-w-0 items-center gap-2.5 md:h-16">
                <LineTile providerId={providerId} />
                <span className="min-w-0">
                  <span className="block truncate text-[16px] leading-tight font-bold">
                    {name}
                  </span>
                  {!succeeded && (
                    <span
                      className="block text-[13px] leading-tight font-semibold capitalize"
                      style={{ color: runStatusColor(run.status) }}
                    >
                      {run.status.replace("_", " ")}
                    </span>
                  )}
                </span>
                {run._id === fastestRunId && (
                  <Badge variant="secondary" className="md:hidden">
                    Fastest
                  </Badge>
                )}
                {run._id === cheapestRunId && (
                  <Badge variant="outline" className="md:hidden">
                    Cheapest
                  </Badge>
                )}
              </div>

              <div className="relative order-3 col-span-2 h-7 md:order-none md:col-span-1 md:h-16">
                {ticks.map((tick) => (
                  <span
                    key={tick}
                    aria-hidden="true"
                    className="absolute inset-y-0 hidden w-px bg-[var(--core-line)] md:block"
                    style={{ left: `${(tick / maxMs) * 100}%` }}
                  />
                ))}
                <div
                  role="img"
                  aria-label={`${name} timing: Boot ${formatMs(run.bootMs)}, Exec ${formatMs(run.execMs)}, Total ${formatMs(totalMs)}`}
                  className="absolute inset-y-0 left-0 flex w-full items-center"
                >
                  <div
                    className="time-boot h-7 rounded-l-[4px] transition-[width] duration-300"
                    style={{ width: `${(run.bootMs / maxMs) * 100}%` }}
                  />
                  <div
                    className="time-exec h-7 rounded-r-[4px] transition-[width] duration-300"
                    style={{ width: `${(run.execMs / maxMs) * 100}%` }}
                  />
                </div>
              </div>

              <div className="flex items-center gap-3 text-right tabular-nums md:text-left">
                <span>
                  <span className="block text-[17px] leading-tight font-bold">
                    {totalMs > 0 ? formatMs(totalMs) : "Waiting"}
                  </span>
                  <span className="text-[13px] text-[var(--core-mute)]">
                    {formatUsd(run.costUsd)}
                  </span>
                </span>
                <span className="hidden flex-col items-start gap-1 md:flex">
                  {run._id === fastestRunId && (
                    <Badge variant="secondary">Fastest</Badge>
                  )}
                  {run._id === cheapestRunId && (
                    <Badge variant="outline">Cheapest</Badge>
                  )}
                </span>
              </div>
            </li>
          );
        })}
      </ul>

      <div
        aria-hidden="true"
        className="hidden gap-x-4 text-[13px] text-[var(--core-mute)] tabular-nums md:grid md:grid-cols-[11rem_minmax(0,1fr)_13rem]"
      >
        <span />
        <div className="relative h-6 border-t-2 border-[var(--core-fg)]">
          {ticks.map((tick) => (
            <span
              key={tick}
              className="absolute top-1 -translate-x-1/2 whitespace-nowrap first:translate-x-0"
              style={{ left: `${(tick / maxMs) * 100}%` }}
            >
              {formatMs(tick)}
            </span>
          ))}
        </div>
      </div>

      <p className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-1 text-[13px] text-[var(--core-mute)]">
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className="time-boot h-3 w-6 rounded-[2px]"
            style={lineColorStyle(null)}
          />
          Boot
        </span>
        <span className="inline-flex items-center gap-2">
          <span
            aria-hidden="true"
            className="time-exec h-3 w-6 rounded-[2px]"
            style={lineColorStyle(null)}
          />
          Command
        </span>
      </p>
    </div>
  );
}
