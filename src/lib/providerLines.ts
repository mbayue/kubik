import type { CSSProperties } from "react";
import type { ProviderId } from "../../packages/sdk/src/providers/adapter";

export interface ProviderLine {
  /** Two letters shown on the tile, so identity never depends on color alone. */
  code: string;
  /** Fill that keeps white text at 4.5:1 or better and reads on both themes. */
  color: string;
}

/** Each Provider's line: the one color and code it keeps on every screen. */
export const PROVIDER_LINES: Record<ProviderId, ProviderLine> = {
  daytona: { code: "Da", color: "#0f6fc6" },
  blaxel: { code: "Bl", color: "#cf3a12" },
  instabox: { code: "In", color: "#137a43" },
  boxd: { code: "Bx", color: "#8b3fd0" },
  luxor: { code: "Lu", color: "#8c6500" },
  modal: { code: "Mo", color: "#4c7a00" },
  vercel: { code: "Ve", color: "#5a6470" },
  sprites: { code: "Sp", color: "#c4238a" },
  archil: { code: "Ar", color: "#00787f" },
  boat: { code: "Bo", color: "#4a56d8" },
  docker: { code: "Do", color: "#8d5a3a" },
};

const UNKNOWN_LINE: ProviderLine = { code: "?", color: "#5a6470" };

/** Line for a Provider id, or a neutral one before routing picks a Provider. */
export function getProviderLine(
  providerId: string | null | undefined,
): ProviderLine {
  return (
    (providerId ? PROVIDER_LINES[providerId as ProviderId] : undefined) ??
    UNKNOWN_LINE
  );
}

/** Sets `--line-color` for `.time-boot`, `.time-exec` and `.line-tile`. */
export function lineColorStyle(
  providerId: string | null | undefined,
): CSSProperties {
  return {
    "--line-color": getProviderLine(providerId).color,
  } as CSSProperties;
}
