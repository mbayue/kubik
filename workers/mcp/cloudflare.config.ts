import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "kubik-mcp",
    entrypoint,
    compatibilityDate: "2026-12-18",
    compatibilityFlags: ["nodejs_compat"],
    domains: ["mcp.kubik.my.id"],
    workersDev: false,
    previewUrls: false,
    observability: {
      enabled: true,
      redactQueryString: true,
      logs: {
        enabled: true,
        headSamplingRate: 1,
      },
      traces: {
        enabled: true,
        headSamplingRate: 0.05,
      },
    },
    env: {
      KUBIK_API_ORIGIN: bindings.text("https://bold-caiman-375.convex.site"),
      ALLOWED_HOSTS: bindings.text("mcp.kubik.my.id"),
      ALLOWED_ORIGINS: bindings.text("mcp.kubik.my.id,kubik.my.id"),
    },
  },
});
