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

/** Ensures a built workspace package `dist/` contains zero leaked test artifacts and zero relative `.ts` specifiers. */
export function assertCleanSdkDist(distDir: string): void {
  for (const distFile of collectDistFiles(distDir)) {
    const rel = path.relative(distDir, distFile).replace(/\\/g, "/");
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

/**
 * Ensures `@kubik-dev/sdk` subpath boundaries remain intact (`remote.js` never
 * pulls in `./standalone/`, `./providers/`, or `./routing/`;
 * `standalone/index.js` never pulls in `../transport.js`).
 */
export function assertSdkSubpathIsolation(sdkDistDir: string): void {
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
}

/**
 * Ensures `dist/redaction.js` stays self-contained. The shared redaction rules
 * are imported by Convex, both Sentry reporters, the MCP server, the CLI and
 * the browser bundle, so the file may depend on nothing but the equally
 * dependency-free `dist/byok.js`, whose spec table drives the BYOK header and
 * credential field name lists: no other sibling module (`./providers/`,
 * `./standalone/`, `./routing/`) and no Node builtin.
 */
export function assertSdkRedactionIsSelfContained(sdkDistDir: string): void {
  assertDistEntryHasNoDependencies(sdkDistDir, "redaction", ["./byok.js"]);
}

/** `dist/byok.js` reaches the same surfaces, plus `dist/remote.js`. */
export function assertSdkByokIsSelfContained(sdkDistDir: string): void {
  assertDistEntryHasNoDependencies(sdkDistDir, "byok");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips complete `import`/`export ... from` statements whose module
 * specifier is allowed, so the dependency scan never masks a forbidden
 * import that shares a line with an allowed one. Matches whole statements
 * only: single-line imports, multi-line `{ ... }` import blocks, bare
 * `import "<specifier>";`, and `export ... from "<specifier>";` forms.
 */
function stripAllowedImportStatements(
  code: string,
  allowedSiblingImports: readonly string[],
): string {
  let stripped = code;
  for (const specifier of allowedSiblingImports) {
    const spec = escapeRegExp(specifier);
    const statement = new RegExp(
      [
        `^[ \\t]*import\\s[^;"'()]*?from\\s+["']${spec}["'][ \\t]*;?`,
        `^[ \\t]*import\\s+["']${spec}["'][ \\t]*;?`,
        `^[ \\t]*export\\s[^;"'()]*?from\\s+["']${spec}["'][ \\t]*;?`,
      ].join("|"),
      "gm",
    );
    stripped = stripped.replace(statement, "");
  }
  return stripped;
}

function assertDistEntryHasNoDependencies(
  sdkDistDir: string,
  name: string,
  allowedSiblingImports: readonly string[] = [],
): void {
  const entry = path.join(sdkDistDir, `${name}.js`);
  if (!fs.existsSync(entry)) {
    throw new Error(
      `Missing built @kubik-dev/sdk/${name} entry (dist/${name}.js)`,
    );
  }

  const code = fs.readFileSync(entry, "utf8");
  // Allowed sibling imports are stripped as complete statements before
  // scanning; each one is held to zero dependencies by its own assertion, so
  // the entry still pulls in nothing beyond the allowlist.
  const scanned = stripAllowedImportStatements(code, allowedSiblingImports);
  const dependency =
    /(?:^|\n)\s*import\s|\bfrom\s+["']|^\s*export\s+[^;\n]*?\sfrom\s+["']|\brequire\s*\(|\bnode:/m;
  const found = dependency.exec(scanned);
  if (found) {
    const line = scanned
      .slice(scanned.lastIndexOf("\n", found.index) + 1)
      .split("\n", 1)[0]
      .trim();
    throw new Error(
      `SDK ${name} regression: packages/sdk/dist/${name}.js must have zero runtime dependencies, found "${line.slice(0, 120)}"`,
    );
  }
}
