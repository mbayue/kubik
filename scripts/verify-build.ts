import fs from "node:fs";
import path from "node:path";

const assetsDir = path.resolve(import.meta.dirname, "../dist/assets");
if (!fs.existsSync(assetsDir)) {
  throw new Error(`Missing build output directory: ${assetsDir}`);
}

const files = fs.readdirSync(assetsDir);
const indexChunk = files.find((f) => /^index-.*\.js$/.test(f));
const docsChunk = files.find((f) => /^DocsPage-.*\.js$/.test(f));
const monoFonts = files.filter((f) => /^jetbrains-mono.*\.woff2$/.test(f));

if (!indexChunk) {
  throw new Error("Missing dist/assets/index-*.js chunk");
}
if (!docsChunk) {
  throw new Error("Missing lazy dist/assets/DocsPage-*.js chunk");
}
if (monoFonts.length === 0) {
  throw new Error("Missing self-hosted jetbrains-mono*.woff2 font assets");
}

const indexPath = path.join(assetsDir, indexChunk);
const docsPath = path.join(assetsDir, docsChunk);
const indexCode = fs.readFileSync(indexPath, "utf8");
const docsCode = fs.readFileSync(docsPath, "utf8");

for (const marker of [
  "What Kubik routes",
  "HARD_SESSION_MAX_TTL_SECONDS",
  "getDocsPages",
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

const indexKiB = (fs.statSync(indexPath).size / 1024).toFixed(2);
const docsKiB = (fs.statSync(docsPath).size / 1024).toFixed(2);
console.log(
  `verify-build OK: ${indexChunk} (${indexKiB} KiB, 0 docs markers), ${docsChunk} (${docsKiB} KiB), ${monoFonts.length} jetbrains-mono .woff2 files.`,
);
