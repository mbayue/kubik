import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
import { ProviderFlag } from "@/components/ProviderFlag";
import { Waves } from "@/components/Waves";
import { formatMs } from "@/lib/numberFormat";
import { fastestTotalMs, laneProgress, wakeShare } from "@/lib/raceLanes";
import { formatRunProviderLabel } from "@/lib/routingLabels";
import { formatUsd } from "@/lib/runDisplay";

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

function Boat() {
  return (
    <svg aria-hidden="true" viewBox="0 0 74 78" className="race-lane-boat">
      <path d="M35 4v52H9z" fill="#fcf4e2" />
      <path d="M40 11v45h22z" fill="#fcf4e2" opacity=".85" />
      <path d="M4 60h66l-9 13H14z" fill="#0b1540" />
      <path d="M36.500 0v60" stroke="#0b1540" strokeWidth="2" />
      <path d="M37 0h12l-3 4 3 4H37z" fill="#ff5a3d" />
    </svg>
  );
}

/**
 * Every lane of a Race as a boat on the same distance of water, so the fastest
 * one is furthest right. Dotted water is boot time, the solid wake is the
 * command. Meant for a `.core-sea` ground.
 */
export function RaceTracks({
  runs,
  fastestRunId,
  cheapestRunId,
}: RaceTracksProps) {
  const listRef = useRef<HTMLUListElement | null>(null);
  const [started, setStarted] = useState(false);
  const fastestMs = fastestTotalMs(runs);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setStarted(true);
        observer.disconnect();
      },
      { threshold: 0.3 },
    );
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="relative">
      <Waves />
      <ul ref={listRef} className="race-lanes">
        {runs.map((run) => {
          const providerId = run.selectedProvider ?? run.pinnedProvider;
          const name = formatRunProviderLabel(providerId);
          const totalMs = run.bootMs + run.execMs;
          const progress = started ? laneProgress(run, fastestMs) : 0;
          const awards = [
            run._id === fastestRunId && "Fastest",
            run._id === cheapestRunId && "Cheapest",
          ].filter(Boolean);
          return (
            <li key={run._id} className="race-lane">
              <span className="race-lane-name">
                <ProviderFlag providerId={providerId} size="sm" />
                <span translate="no">{name}</span>
                {awards.length > 0 && (
                  <span className="font-sans text-[15px] font-semibold tracking-normal">
                    {awards.join(", ")}
                  </span>
                )}
              </span>
              <div
                role="img"
                aria-label={`${name} timing: Boot ${formatMs(run.bootMs)}, Exec ${formatMs(run.execMs)}, Total ${formatMs(totalMs)}`}
                className="race-lane-course"
              >
                <div className="race-lane-rope" />
                <div
                  className="race-lane-sail"
                  style={
                    {
                      "--at": progress,
                      "--exec": progress * wakeShare(run),
                    } as CSSProperties
                  }
                >
                  <div className="race-lane-wake" />
                  <Boat />
                </div>
              </div>
              <span className="race-lane-time">
                <b>
                  {run.status === "succeeded"
                    ? formatMs(totalMs)
                    : run.status
                        .replace("_", " ")
                        .replace(/^./, (c) => c.toUpperCase())}
                </b>
                {formatUsd(run.costUsd)}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
