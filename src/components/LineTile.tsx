import { getProviderCode } from "@/lib/providerCodes";

export interface LineTileProps {
  providerId: string | null | undefined;
  size?: "sm" | "lg";
  /** Outline only, for a Provider that can't take a Run right now. */
  muted?: boolean;
}

/** Tile with the Provider's two-letter code. Always sits next to the Provider name. */
export function LineTile({ providerId, size, muted }: LineTileProps) {
  return (
    <span
      aria-hidden="true"
      className="line-tile"
      data-size={size}
      data-muted={muted || undefined}
    >
      {getProviderCode(providerId)}
    </span>
  );
}
