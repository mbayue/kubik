import fs from "node:fs";
import path from "node:path";

function collectDistFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectDistFiles(fullPath));
    } else {
      out.push(fullPath);
    }
  }
  return out;
}

/** Ensures built SDK output contains zero leaked test artifacts and zero relative `.ts` specifiers. */
export function assertCleanSdkDist(sdkDistDir: string): void {
  for (const distFile of collectDistFiles(sdkDistDir)) {
    const rel = path.relative(sdkDistDir, distFile).replace(/\\/g, "/");
    if (/\.test\.|testHelpers/.test(rel)) {
      throw new Error(
        `SDK build regression: test artifact leaked into dist/${rel}`,
      );
    }
    if (distFile.endsWith(".js") || distFile.endsWith(".d.ts")) {
      const code = fs.readFileSync(distFile, "utf8");
      const badSpecifier =
        /(?:from\s+|import\s*\(|import\s+)["']\.\.?\/[^"'\r\n]*\.ts["']/.exec(
          code,
        );
      if (badSpecifier) {
        throw new Error(
          `SDK dist specifier regression in dist/${rel}: found "${badSpecifier[0]}" (must use .js)`,
        );
      }
    }
  }
}
