import type { ProviderId } from "../../packages/sdk/src/providers/adapter";

/** A flag is a 27 by 20 field: one path drawn in ink and an optional one in the flag color. */
export interface FlagDesign {
  ink?: string;
  red?: string;
}

/** Signal flag of each Provider, the same on every screen. */
export const PROVIDER_FLAGS: Record<ProviderId, FlagDesign> = {
  // Quartered
  daytona: { ink: "M0 0h13.500v10H0z", red: "M13.500 10H27v10H13.500z" },
  // Split from corner to corner
  blaxel: { ink: "M0 0h27L0 20z" },
  // Square in a field
  instabox: { ink: "M0 0h27v20H0zM8 5v10h11V5z", red: "M8 5h11v10H8z" },
  // Cross
  boxd: { ink: "M0 7.500h8.500V0h6v7.500H27v5H14.500V20h-6v-7.500H0z" },
  // Diamond
  luxor: { red: "M13.500 1 26 10l-12.500 9L1 10z" },
  // Three upright bands
  modal: { ink: "M0 0h9v20H0z", red: "M18 0h9v20h-9z" },
  // Pennant
  vercel: { ink: "M0 0l27 10L0 20z" },
  // Three level bands
  sprites: { ink: "M0 0h27v6.500H0z", red: "M0 13.500h27V20H0z" },
  // Disc
  archil: {
    ink: "M13.500 3.500a6.500 6.500 0 1 0 0 13 6.500 6.500 0 0 0 0-13z",
  },
  // Diagonal cross
  boat: {
    red: "M0 0h5l8.500 6.500L22 0h5v3.500L18.500 10l8.500 6.500V20h-5l-8.500-6.500L5 20H0v-3.500L8.500 10 0 3.500z",
  },
  // Inset frame with a striped canton
  smolmachines: {
    ink: "M3 3h21v14H3zM5 5v10h17V5z",
    red: "M5 5h8v2H5zM5 9h8v2H5z",
  },
  // Checks
  docker: {
    ink: "M0 0h9v7H0zM18 0h9v7h-9zM9 7h9v6H9zM0 13h9v7H0zM18 13h9v7h-9z",
  },
};

/** Flag for a Provider id, or a plain one before routing picks a Provider. */
export function getProviderFlag(
  providerId: string | null | undefined,
): FlagDesign {
  return (
    (providerId ? PROVIDER_FLAGS[providerId as ProviderId] : undefined) ?? {}
  );
}
