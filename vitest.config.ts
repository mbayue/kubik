import path from "node:path";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
    },
  },
  test: {
    environment: "edge-runtime",
    testTimeout: 15_000,
    include: [
      "convex/**/*.test.ts",
      "packages/sdk/src/**/*.test.ts",
      "packages/mcp/src/**/*.test.ts",
      "packages/cli/src/**/*.test.ts",
      "scripts/**/*.test.ts",
      "src/**/*.test.ts",
      "workers/api-proxy/src/**/*.test.ts",
      "workers/mcp/src/**/*.test.ts",
    ],
    server: {
      deps: {
        inline: ["convex-test", /@convex-dev\/.*/],
      },
    },
  },
});
