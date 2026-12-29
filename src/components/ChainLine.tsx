import type { Doc } from "../../convex/_generated/dataModel";
import { ProviderFlag } from "@/components/ProviderFlag";
import { formatProviderName } from "@/lib/routingLabels";

type ProviderId = Doc<"providers">["providerId"];

const PLACES = ["first", "second", "third", "fourth"];

/** The Failover chain as a short list, first Provider at the top. */
export function ChainLine({
  chain,
  notes,
}: {
  chain: ReadonlyArray<ProviderId>;
  /** Short text under each Provider, by position. */
  notes?: ReadonlyArray<string>;
}) {
  return (
    <ol aria-label="Failover chain order" className="chain-list">
      {chain.map((providerId, index) => (
        <li key={providerId}>
          <ProviderFlag providerId={providerId} size="lg" />
          <span className="min-w-0">
            <span className="block font-display text-[24px] leading-tight tracking-[-0.02em]">
              {formatProviderName(providerId)}
            </span>
            {notes?.[index] && (
              <span className="text-[15px]">{notes[index]}</span>
            )}
          </span>
          <b className="self-start pt-1 text-[15px] font-semibold">
            {PLACES[index] ?? index + 1}
          </b>
        </li>
      ))}
    </ol>
  );
}
