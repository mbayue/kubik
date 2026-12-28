import type { ProviderId } from "../../packages/sdk/src/providers/adapter";

/** Two letters shown on a Provider's tile, the same on every screen. */
export const PROVIDER_CODES: Record<ProviderId, string> = {
  daytona: "Da",
  blaxel: "Bl",
  instabox: "In",
  boxd: "Bx",
  luxor: "Lu",
  modal: "Mo",
  vercel: "Ve",
  sprites: "Sp",
  archil: "Ar",
  boat: "Bo",
  docker: "Do",
};

/** Tile code for a Provider id, or "?" before routing picks a Provider. */
export function getProviderCode(providerId: string | null | undefined): string {
  return (
    (providerId ? PROVIDER_CODES[providerId as ProviderId] : undefined) ?? "?"
  );
}
