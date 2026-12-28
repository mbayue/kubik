import type { Doc } from "../../convex/_generated/dataModel";
import { LineTile } from "@/components/LineTile";
import { getProviderLine } from "@/lib/providerLines";
import { formatProviderName } from "@/lib/routingLabels";

type ProviderId = Doc<"providers">["providerId"];

/** The Failover chain as one line of stops, first Provider at the top. */
export function ChainLine({
  chain,
  notes,
}: {
  chain: ReadonlyArray<ProviderId>;
  /** Short text beside each stop, by position. */
  notes?: ReadonlyArray<string>;
}) {
  return (
    <ol aria-label="Failover chain order" className="flex flex-col">
      {chain.map((providerId, index) => (
        <li
          key={providerId}
          className="relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-4 pb-7 last:pb-0"
        >
          {index < chain.length - 1 && (
            <span
              aria-hidden="true"
              className="absolute top-4 bottom-0 left-[13px] w-2.5"
              style={{ backgroundColor: getProviderLine(providerId).color }}
            />
          )}
          <span className="relative">
            <LineTile providerId={providerId} size="lg" />
          </span>
          <span className="min-w-0">
            <span className="block text-[20px] leading-tight font-bold">
              {formatProviderName(providerId)}
            </span>
            {notes?.[index] && (
              <span className="text-[15px] text-[var(--core-mute)]">
                {notes[index]}
              </span>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
}
