import { defineConfig } from "eslint/config";
import js from "@eslint/js";
import globals from "globals";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import tseslint from "typescript-eslint";
import convexPlugin from "@convex-dev/eslint-plugin";

export default defineConfig([
  {
    ignores: [
      "dist",
      "packages/sdk/dist",
      "packages/mcp/dist",
      "packages/cli/dist",
      "eslint.config.js",
      "convex/_generated",
      "postcss.config.js",
      "tailwind.config.js",
      "vite.config.ts",
      "vitest.config.ts",
      "opendesign",
      ".vercel",
      "workers/api-proxy/node_modules",
      "workers/api-proxy/.cloudflare",
      "workers/api-proxy/cloudflare.config.ts",
      "workers/api-proxy/vite.config.ts",
      "workers/api-proxy/src/index.ts",
      "workers/mcp/node_modules",
      "workers/mcp/.cloudflare",
      "workers/mcp/cloudflare.config.ts",
      "workers/mcp/vite.config.ts",
      "workers/mcp/src/index.ts",
    ],
  },
  {
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommendedTypeChecked,
    ],
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      ecmaVersion: 2020,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        project: [
          "./tsconfig.node.json",
          "./tsconfig.app.json",
          "./convex/tsconfig.json",
          "./packages/sdk/tsconfig.json",
          "./packages/mcp/tsconfig.json",
          "./packages/cli/tsconfig.json",
        ],
      },
    },
    plugins: {
      "react-hooks": reactHooks,
      "react-refresh": reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      "react-refresh/only-export-components": [
        "warn",
        { allowConstantExport: true },
      ],
      // All of these overrides ease getting into
      // TypeScript, and can be removed for stricter
      // linting down the line.

      // Only warn on unused variables, and ignore variables starting with `_`
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_" },
      ],

      // Allow escaping the compiler
      "@typescript-eslint/ban-ts-comment": "error",

      // Allow explicit `any`s
      "@typescript-eslint/no-explicit-any": "off",

      // START: Allow implicit `any`s
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // END: Allow implicit `any`s

      // Allow async functions without await
      // for consistency (esp. Convex `handler`s)
      "@typescript-eslint/require-await": "off",
    },
  },
  {
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: {
      "react-refresh/only-export-components": "off",
    },
  },
  {
    files: ["convex/**/*.ts"],
    ignores: ["convex/relayStorage.ts", "convex/**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='store'][callee.object.type='MemberExpression'][callee.object.property.name='storage']",
          message:
            "Use storeRelayBlob(ctx, payload, contentType) from convex/relayStorage.ts so Blob MIME types are always explicitly set.",
        },
      ],
    },
  },
  ...convexPlugin.configs.recommended,
]);
