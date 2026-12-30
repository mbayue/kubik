import { getProviderByokSpec } from "@kubik-dev/sdk/byok";
import { PROVIDER_CATALOG } from "@kubik-dev/sdk/providers/catalog";
import type { DocBlock } from "./types";

const rest = "No package. The adapter uses fetch on Node 20+, Bun or Convex.";

const standaloneNotes = {
  daytona: "@daytonaio/sdk",
  blaxel: "@blaxel/core",
  instabox: "@insforge/instabox-sdk",
  boxd: "@boxd-sh/sdk",
  luxor: "@luxorai/sandbox. Requires Node 22+ or Bun.",
  modal: "modal. Requires Node 22+ or Bun.",
  vercel:
    "@vercel/sandbox. Requires Node 22.19+. Bun's undici shim does not support Dispatcher1Wrapper.",
  sprites: rest,
  archil:
    "disk (^1.22.0), the npm package for Archil's SDK. Requires Node 22.19+. Use the region that issued the API key.",
  boat: rest + " No Preview URLs, Custom Images or xlarge Sandbox Size.",
  smolmachines: rest,
  docker: "No package. Requires a running Docker Engine.",
} satisfies Record<(typeof PROVIDER_CATALOG)[number]["id"], string>;

function formatFields(id: string, field: "standaloneEnv" | "header"): string {
  const fields = getProviderByokSpec(id)?.fields ?? [];
  const required = fields.filter((entry) => entry.required);
  const optional = fields.filter((entry) => !entry.required);
  return [
    required.map((entry) => entry[field]).join(" + "),
    ...optional.map((entry) => entry[field] + " (optional)"),
  ].join(", ");
}

function byokHeaders(id: string): string {
  const headers = formatFields(id, "header");
  const requiredCount =
    getProviderByokSpec(id)?.fields.filter((entry) => entry.required).length ??
    0;
  if (id === "boat")
    return headers + " (required on hosted Kubik for Runs and Sessions)";
  if (!headers) return "None";
  return requiredCount > 1 ? "Use together: " + headers : headers;
}

export const providerCredentialsTable: Extract<DocBlock, { kind: "table" }> = {
  kind: "table",
  caption: "Provider keys and BYOK headers",
  columns: [
    "Provider",
    "Deployment env vars",
    "BYOK headers",
    "Standalone package and runtime",
  ],
  rows: PROVIDER_CATALOG.map(({ id, name }) => [
    name,
    id === "boat"
      ? "None on hosted Kubik. Standalone clients can read BOAT_API_KEY."
      : id === "docker"
        ? "KUBIK_DOCKER_ENABLED"
        : formatFields(id, "standaloneEnv"),
    byokHeaders(id),
    standaloneNotes[id],
  ]),
};

export const remoteByokHeadersTable: Extract<DocBlock, { kind: "table" }> = {
  kind: "table",
  caption: "Optional per-request BYOK headers",
  columns: ["Provider", "BYOK headers"],
  rows: PROVIDER_CATALOG.filter(({ kind }) => kind === "real").map(
    ({ id, name }) => [name, byokHeaders(id)],
  ),
};
