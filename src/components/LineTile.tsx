import { getProviderLine, lineColorStyle } from "@/lib/providerLines";

export interface LineTileProps {
  providerId: string | null | undefined;
  size?: "sm" | "lg";
  /** Outline only, for a Provider that can't take a Run right now. */
  muted?: boolean;
}

/** Colored cube face with the Provider's two-letter code. Always sits next to the Provider name. */
export function LineTile({ providerId, size, muted }: LineTileProps) {
  return (
    <span
      aria-hidden="true"
      className="line-tile"
      data-size={size}
      data-muted={muted || undefined}
      style={lineColorStyle(providerId)}
    >
      {getProviderLine(providerId).code}
    </span>
  );
}
