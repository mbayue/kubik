import fs from "node:fs";
import path from "node:path";
import { assertCleanSdkDist } from "./sdkDistCheck.js";

const distDir = path.resolve(import.meta.dirname, "../dist");
const assetsDir = path.join(distDir, "assets");
if (!fs.existsSync(assetsDir)) {
  throw new Error(`Missing build output directory: ${assetsDir}`);
}

const themeInitPath = path.join(distDir, "theme-init.js");
if (!fs.existsSync(themeInitPath)) {
  throw new Error(`Missing static theme bootstrap script: ${themeInitPath}`);
}

const robotsPath = path.join(distDir, "robots.txt");
if (!fs.existsSync(robotsPath)) {
  throw new Error(`Missing static crawler policy: ${robotsPath}`);
}

for (const agentDoc of [
  "llms.txt",
  "llms-full.txt",
  "openapi.json",
  ...[
    "quickstart",
    "api",
    "routing",
    "sessions",
    "providers",
    "sdk",
    "mcp",
    "security",
  ].map((slug) => `docs/${slug}.md`),
]) {
  const agentDocPath = path.join(distDir, agentDoc);
  if (!fs.existsSync(agentDocPath)) {
    throw new Error(
      `Missing agent-readable doc ${agentDoc} (run bun run docs:generate): ${agentDocPath}`,
    );
  }
}

const indexHtmlPath = path.join(distDir, "index.html");
if (!fs.existsSync(indexHtmlPath)) {
  throw new Error(`Missing built entry HTML: ${indexHtmlPath}`);
}
const indexHtml = fs.readFileSync(indexHtmlPath, "utf8");
const linkTags = indexHtml.match(/<link\b[^>]*>/gi) ?? [];
for (const fontPrefix of [
  "geist-latin-wght-normal-",
  "jetbrains-mono-latin-wght-normal-",
]) {
  const hrefPattern = new RegExp(
    `\\bhref="/assets/${fontPrefix}[^"]+\\.woff2"`,
    "i",
  );
  const hasPreload = linkTags.some(
    (tag) =>
      /\brel="preload"/i.test(tag) &&
      /\bas="font"/i.test(tag) &&
      /\btype="font\/woff2"/i.test(tag) &&
      /\bcrossorigin\b/i.test(tag) &&
      hrefPattern.test(tag),
  );
  if (!hasPreload) {
    throw new Error(
      `Missing font preload link for ${fontPrefix}*.woff2 in dist/index.html`,
    );
  }
}

const files = fs.readdirSync(assetsDir);
const indexChunk = files.find((f) => /^index-.*\.js$/.test(f));
const docsChunk = files.find((f) => /^DocsPage-.*\.js$/.test(f));
const notFoundChunk = files.find((f) => /^NotFoundPage-.*\.js$/.test(f));
const landingOptionsChunk = files.find((f) =>
  /^LandingRunOptionsPanel-.*\.js$/.test(f),
);
const sentryRuntimeChunk = files.find((f) => /^sentryRuntime-.*\.js$/.test(f));
const monoFonts = files.filter((f) => /^jetbrains-mono.*\.woff2$/.test(f));

if (!indexChunk) {
  throw new Error("Missing dist/assets/index-*.js chunk");
}
if (!docsChunk) {
  throw new Error("Missing lazy dist/assets/DocsPage-*.js chunk");
}
if (!notFoundChunk) {
  throw new Error("Missing lazy dist/assets/NotFoundPage-*.js chunk");
}
if (!landingOptionsChunk) {
  throw new Error("Missing lazy dist/assets/LandingRunOptionsPanel-*.js chunk");
}
const sentryDsnConfigured = Boolean(process.env.VITE_SENTRY_DSN?.trim());
if (sentryDsnConfigured && !sentryRuntimeChunk) {
  throw new Error(
    "Missing lazy dist/assets/sentryRuntime-*.js chunk while VITE_SENTRY_DSN is set",
  );
}
if (monoFonts.length === 0) {
  throw new Error("Missing self-hosted jetbrains-mono*.woff2 font assets");
}

const indexPath = path.join(assetsDir, indexChunk);
const docsPath = path.join(assetsDir, docsChunk);
const notFoundPath = path.join(assetsDir, notFoundChunk);
const landingOptionsPath = path.join(assetsDir, landingOptionsChunk);
const indexCode = fs.readFileSync(indexPath, "utf8");
const docsCode = fs.readFileSync(docsPath, "utf8");
const notFoundCode = fs.readFileSync(notFoundPath, "utf8");
const landingOptionsCode = fs.readFileSync(landingOptionsPath, "utf8");

for (const marker of [
  "What Kubik routes",
  "HARD_SESSION_MAX_TTL_SECONDS",
  "getDocsPages",
  "Route diagnostics",
  "404 / Route not found",
  "sentry.javascript",
  "sentry_key",
  "select-trigger",
  "Provider pin",
]) {
  if (indexCode.includes(marker)) {
    throw new Error(
      `Bundle-splitting regression: ${indexChunk} contains "${marker}"`,
    );
  }
}

for (const marker of ["What Kubik routes", "HARD_SESSION_MAX_TTL_SECONDS"]) {
  if (!docsCode.includes(marker)) {
    throw new Error(
      `Lazy DocsPage chunk ${docsChunk} is missing expected marker "${marker}"`,
    );
  }
}

for (const marker of ["Route diagnostics", "404 / Route not found"]) {
  if (!notFoundCode.includes(marker)) {
    throw new Error(
      `Lazy NotFoundPage chunk ${notFoundChunk} is missing expected marker "${marker}"`,
    );
  }
}

if (!landingOptionsCode.includes("Provider pin")) {
  throw new Error(
    `Lazy LandingRunOptionsPanel chunk ${landingOptionsChunk} is missing expected marker "Provider pin"`,
  );
}

const lazyChunksCode = files
  .filter((f) => f.endsWith(".js") && f !== indexChunk)
  .map((f) => fs.readFileSync(path.join(assetsDir, f), "utf8"));
if (!lazyChunksCode.some((code) => code.includes("select-trigger"))) {
  throw new Error(
    "Expected select-trigger UI primitives in a lazy chunk outside index-*.js",
  );
}

const MAX_INDEX_KIB = 460;
const MAX_SENTRY_RUNTIME_KIB = 130;

let sentrySummary = "";
if (sentryRuntimeChunk) {
  const sentryRuntimePath = path.join(assetsDir, sentryRuntimeChunk);
  const sentryRuntimeCode = fs.readFileSync(sentryRuntimePath, "utf8");
  for (const marker of ["sentry_key", "sentry.javascript"]) {
    if (!sentryRuntimeCode.includes(marker)) {
      throw new Error(
        `Lazy Sentry runtime chunk ${sentryRuntimeChunk} is missing expected marker "${marker}"`,
      );
    }
  }
  const sentryRuntimeKiBNum = fs.statSync(sentryRuntimePath).size / 1024;
  if (sentryRuntimeKiBNum > MAX_SENTRY_RUNTIME_KIB) {
    throw new Error(
      `Sentry runtime tree-shake regression: ${sentryRuntimeChunk} (${sentryRuntimeKiBNum.toFixed(2)} KiB) exceeds ${MAX_SENTRY_RUNTIME_KIB} KiB cap`,
    );
  }
  sentrySummary = `, ${sentryRuntimeChunk} (${sentryRuntimeKiBNum.toFixed(2)} KiB)`;
} else {
  for (const chunkCode of [indexCode, ...lazyChunksCode]) {
    for (const marker of ["sentry_key", "sentry.javascript"]) {
      if (chunkCode.includes(marker)) {
        throw new Error(
          `Expected Sentry dead-code elimination without sentryRuntime chunk, but found "${marker}"`,
        );
      }
    }
  }
  sentrySummary = ", sentryRuntime eliminated (no VITE_SENTRY_DSN)";
}

const sdkDistDir = path.resolve(import.meta.dirname, "../packages/sdk/dist");
let sdkSummary = "";
if (fs.existsSync(sdkDistDir)) {
  assertCleanSdkDist(sdkDistDir);

  const remoteEntry = path.join(sdkDistDir, "remote.js");
  const standaloneEntry = path.join(sdkDistDir, "standalone/index.js");
  if (!fs.existsSync(remoteEntry) || !fs.existsSync(standaloneEntry)) {
    throw new Error(
      "Missing built @kubik-dev/sdk subpath bundles (remote.js / standalone/index.js)",
    );
  }

  const remoteCode = fs.readFileSync(remoteEntry, "utf8");
  for (const forbidden of ["./standalone/", "./providers/", "./routing/"]) {
    if (remoteCode.includes(forbidden)) {
      throw new Error(
        `SDK subpath regression: packages/sdk/dist/remote.js imports "${forbidden}"`,
      );
    }
  }

  const standaloneCode = fs.readFileSync(standaloneEntry, "utf8");
  if (standaloneCode.includes("../transport.js")) {
    throw new Error(
      'SDK subpath regression: packages/sdk/dist/standalone/index.js imports "../transport.js"',
    );
  }

  const remoteKiB = (fs.statSync(remoteEntry).size / 1024).toFixed(2);
  const standaloneKiB = (fs.statSync(standaloneEntry).size / 1024).toFixed(2);
  sdkSummary = `, remote.js (${remoteKiB} KiB), standalone/index.js (${standaloneKiB} KiB), 0 .ts specifiers`;
}

const indexKiBNum = fs.statSync(indexPath).size / 1024;
const docsKiBNum = fs.statSync(docsPath).size / 1024;
const notFoundKiBNum = fs.statSync(notFoundPath).size / 1024;

if (indexKiBNum > MAX_INDEX_KIB) {
  throw new Error(
    `Entry bundle budget regression: ${indexChunk} (${indexKiBNum.toFixed(2)} KiB) exceeds ${MAX_INDEX_KIB} KiB cap`,
  );
}

console.log(
  `verify-build OK: ${indexChunk} (${indexKiBNum.toFixed(2)} KiB, 0 docs/Sentry/Select markers), ${docsChunk} (${docsKiBNum.toFixed(2)} KiB), ${notFoundChunk} (${notFoundKiBNum.toFixed(2)} KiB)${sentrySummary}, ${monoFonts.length} jetbrains-mono .woff2 files${sdkSummary}.`,
);
