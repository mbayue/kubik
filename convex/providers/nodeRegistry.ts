"use node";

import type {
  ProviderId,
  ProviderRegistry,
  SandboxProviderAdapter,
} from "./adapter";
import { createArchilAdapter } from "./archil";
import { createBlaxelAdapter } from "./blaxel";
import { createBoatAdapter } from "./boat";
import { createSmolmachinesAdapter } from "./smolmachines";
import { createBoxdAdapter } from "./boxd";
import { createDaytonaAdapter } from "./daytona";
import { createDockerAdapter } from "./docker";
import { createInstaboxAdapter } from "./instabox";
import { createLuxorAdapter } from "./luxor";
import { createModalAdapter } from "./modal";
import { createSpritesAdapter } from "./sprites";
import { createVercelAdapter } from "./vercel";
import { getTestOverrideRegistry } from "./registry";

let cachedNodeRegistry: ProviderRegistry | null = null;

function getDefaultNodeRegistry(): ProviderRegistry {
  if (cachedNodeRegistry) {
    return cachedNodeRegistry;
  }

  cachedNodeRegistry = {
    daytona: createDaytonaAdapter(),
    blaxel: createBlaxelAdapter(),
    instabox: createInstaboxAdapter(),
    boxd: createBoxdAdapter(),
    luxor: createLuxorAdapter(),
    modal: createModalAdapter(),
    vercel: createVercelAdapter(),
    sprites: createSpritesAdapter(),
    archil: createArchilAdapter(),
    boat: createBoatAdapter(),
    smolmachines: createSmolmachinesAdapter(),
    docker: createDockerAdapter(),
  };

  return cachedNodeRegistry;
}

export function getNodeProviderAdapter(id: ProviderId): SandboxProviderAdapter {
  const override = getTestOverrideRegistry();
  if (override) {
    return override[id];
  }
  return getDefaultNodeRegistry()[id];
}
