import { SANDBOX_SIZES, type ProviderSizeTable } from "@kubik-dev/sdk";
import {
  formatDurationMs,
  formatTable,
  formatUsd,
  writeJson,
} from "../output.js";
import type { CliCommandContext } from "./context.js";

function formatSizes(sizeTable: ProviderSizeTable): string {
  const supported = SANDBOX_SIZES.filter(
    (size) => sizeTable.sizes[size] !== undefined,
  );
  return ["default", ...supported].join(", ");
}

/** `kubik providers`: lists Providers with health, latency, price, sizes, and capabilities. */
export async function providersCommand(
  ctx: CliCommandContext,
): Promise<number> {
  const { io, config, client, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const providers = await client.providers();

  if (json) {
    writeJson(io, { ok: true, providers }, knownSecrets);
    return 0;
  }

  const rows = providers.map((p) => [
    p.providerId,
    p.kind,
    p.status,
    formatDurationMs(p.medianBootMs),
    formatDurationMs(p.medianExecMs),
    formatUsd(p.hourlyUsd),
    p.imageKind,
    formatSizes(p.sizeTable),
    p.capabilities.length > 0 ? p.capabilities.join(", ") : "-",
  ]);
  io.stdout.write(
    formatTable(
      [
        "Provider ID",
        "Kind",
        "Status",
        "Boot ms",
        "Exec ms",
        "Hourly USD",
        "Image Kind",
        "Sizes",
        "Capabilities",
      ],
      rows,
      knownSecrets,
    ),
  );
  if (providers.some((p) => p.kind === "local")) {
    io.stdout.write(
      "\nDocker runs a local container (not a VM) that shares the host kernel.\n",
    );
  }
  return 0;
}
