// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  PROVIDER_CATALOG,
} from "../../packages/sdk/src/index";
import { REMOTE_BYOK_ENV_VARS } from "../../packages/mcp/src/config";
import {
  CHARACTER_LIMIT as MCP_CHARACTER_LIMIT,
  MAX_INLINE_FILE_WRITE_BYTES,
  SERVER_NAME as MCP_SERVER_NAME,
} from "../../packages/mcp/src/constants";
import {
  API_ORIGIN,
  buildOpenApi,
  byokHeaderNames,
  generateAgentDocs,
  providerByokHeaderNames,
} from "../../scripts/generate-agent-docs";
import { getDocsPages } from "./docsContent";
import { parseDocPath } from "./docsRoutes";
import { isPlainLeftClick } from "./navigation";

const CLOUD_PROVIDERS = PROVIDER_CATALOG.filter((p) => p.kind === "real");
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function collectSourceFiles(dirRel: string): string[] {
  const root = path.join(REPO_ROOT, dirRel);
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    const rel = path.relative(REPO_ROOT, abs);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(rel));
    } else if (
      /\.(ts|tsx|css)$/.test(entry.name) &&
      !entry.name.endsWith(".test.ts")
    ) {
      files.push(rel);
    }
  }
  return files;
}

function collectAllFiles(dirRel: string): string[] {
  const root = path.join(REPO_ROOT, dirRel);
  const files: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const abs = path.join(root, entry.name);
    const rel = path.relative(REPO_ROOT, abs).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") {
        files.push(...collectAllFiles(rel));
      }
    } else {
      files.push(rel);
    }
  }
  return files;
}

function globSegmentToRegex(glob: string): RegExp {
  let regexStr = "^";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else {
      regexStr += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  regexStr += "$";
  return new RegExp(regexStr);
}

function matchesVercelIgnoreRule(rule: string, relPath: string): boolean {
  const normalizedPath = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalizedPath.split("/");
  const dirOnly = rule.endsWith("/");
  const trimmedRule = dirOnly ? rule.slice(0, -1) : rule;
  if (!trimmedRule) return false;

  const anchoredToRoot = trimmedRule.startsWith("/");
  const pattern = anchoredToRoot ? trimmedRule.slice(1) : trimmedRule;
  if (!pattern) return false;

  const matcher = globSegmentToRegex(pattern);

  if (anchoredToRoot) {
    for (let end = 1; end < segments.length; end++) {
      if (matcher.test(segments.slice(0, end).join("/"))) {
        return true;
      }
    }
    return !dirOnly && matcher.test(normalizedPath);
  }

  for (let start = 0; start < segments.length; start++) {
    for (let end = start + 1; end < segments.length; end++) {
      if (matcher.test(segments.slice(start, end).join("/"))) {
        return true;
      }
    }
    if (!dirOnly && matcher.test(segments.slice(start).join("/"))) {
      return true;
    }
  }
  return false;
}

function parseCspDirectives(cspValue: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of cspValue.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [directive, ...tokens] = trimmed.split(/\s+/);
    map.set(directive.toLowerCase(), tokens);
  }
  return map;
}

describe("repoGuardrails", () => {
  it("keeps index.html external links compatible with vercel.json Content-Security-Policy", () => {
    const html = readRepoFile("index.html");
    const vercelConfig = JSON.parse(readRepoFile("vercel.json")) as {
      headers?: Array<{
        headers?: Array<{ key: string; value: string }>;
      }>;
    };

    expect(html).not.toContain("fonts.googleapis.com");
    expect(html).not.toContain("fonts.gstatic.com");

    const cspValues: string[] = [];
    for (const rule of vercelConfig.headers ?? []) {
      for (const h of rule.headers ?? []) {
        if (h.key.toLowerCase() === "content-security-policy") {
          cspValues.push(h.value);
        }
      }
    }
    expect(cspValues.length).toBeGreaterThan(0);

    const directives = parseCspDirectives(cspValues[0]);
    const defaultSrc = directives.get("default-src") ?? [];
    const scriptSrc = directives.get("script-src") ?? defaultSrc;
    const styleSrc = directives.get("style-src") ?? defaultSrc;
    const fontSrc = directives.get("font-src") ?? defaultSrc;
    const connectSrc = directives.get("connect-src") ?? defaultSrc;

    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(connectSrc).toContain("'self'");
    expect(connectSrc).toContain("https://*.convex.cloud");
    expect(connectSrc).toContain("wss://*.convex.cloud");
    expect(connectSrc).toContain("https://api.kubik.my.id");
    expect(connectSrc).toContain("https://*.convex.site");
    expect(connectSrc).toContain("https://*.ingest.us.sentry.io");
    // Merry Shipmas user counter: the script and its beacon endpoint only.
    expect(scriptSrc).toEqual(["'self'", "https://app.merryshipmas.com"]);
    expect(scriptSrc).not.toContain("https:");
    expect(scriptSrc).not.toContain("*");
    expect(connectSrc).toContain("https://app.merryshipmas.com");
    expect(connectSrc).not.toContain("https:");
    expect(connectSrc).not.toContain("wss:");
    expect(connectSrc).not.toContain("*");

    const scriptTags = Array.from(
      html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi),
    );
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scriptTags) {
      expect(/\bsrc=["'][^"']+["']/i.test(attrs)).toBe(true);
      expect(body.trim()).toBe("");
    }
    const externalScripts = scriptTags
      .map(([, attrs]) => {
        const attributes = new Map<string, string>();
        for (const match of attrs.matchAll(
          /([^\s=]+)\s*=\s*["']([^"']*)["']/g,
        )) {
          attributes.set(match[1].toLowerCase(), match[2]);
        }
        return attributes;
      })
      .filter((attributes) => /^https:\/\//i.test(attributes.get("src") ?? ""));
    expect(externalScripts).toHaveLength(1);
    expect(externalScripts[0].get("src")).toBe(
      "https://app.merryshipmas.com/u.js",
    );
    expect(externalScripts[0].get("data-project")).toBe("kubik");
    expect(fs.existsSync(path.join(REPO_ROOT, "public/theme-init.js"))).toBe(
      true,
    );
    expect(html).toMatch(/<meta\s+name="description"/i);
    const themeColorMeta = html.match(
      /<meta\b[^>]*\bname="theme-color"[^>]*>/i,
    )?.[0];
    expect(themeColorMeta).toBeDefined();
    expect(themeColorMeta).toMatch(/\bcontent="#f7f7f2"/i);
    const themeInit = readRepoFile("public/theme-init.js");
    expect(themeInit).toContain("#0d1017");
    expect(themeInit).toContain("#f7f7f2");
    expect(fs.existsSync(path.join(REPO_ROOT, "public/robots.txt"))).toBe(true);
    expect(readRepoFile("public/robots.txt")).toContain("User-agent:");

    const externalRefs = Array.from(
      html.matchAll(
        /<(link|script)\b[^>]*(href|src)=["'](https?:\/\/[^"']+)["'][^>]*>/gi,
      ),
    );
    for (const match of externalRefs) {
      const tag = match[1].toLowerCase();
      const url = new URL(match[3]);
      expect(url.protocol).toBe("https:");
      const allowedTokens =
        tag === "script"
          ? scriptSrc
          : match[0].includes("stylesheet")
            ? styleSrc
            : fontSrc;
      const permitted =
        allowedTokens.includes(url.origin) ||
        allowedTokens.includes("https:") ||
        allowedTokens.includes("*");
      expect(
        permitted,
        `Origin ${url.origin} in index.html must be permitted by vercel.json CSP`,
      ).toBe(true);
    }
  });

  it("enforces zero em dashes, transition-all, or asChild in src/", () => {
    const files = collectSourceFiles("src");
    expect(files.length).toBeGreaterThan(0);

    for (const relPath of files) {
      const content = readRepoFile(relPath);
      expect(content, `${relPath} contains em dash`).not.toContain("\u2014");
      expect(content, `${relPath} contains transition-all`).not.toContain(
        "transition-all",
      );
      expect(content, `${relPath} contains asChild`).not.toContain("asChild");
    }

    for (const relPath of [
      ...collectSourceFiles("workers/api-proxy/src"),
      ...collectSourceFiles("workers/mcp/src"),
      ...collectSourceFiles("packages/mcp/src"),
    ]) {
      const content = readRepoFile(relPath);
      expect(content, `${relPath} contains em dash`).not.toContain("\u2014");
    }

    for (const readmeRel of [
      "README.md",
      "CODING_STANDARDS.md",
      "hackathon.md",
      "packages/sdk/README.md",
      "packages/sdk/CHANGELOG.md",
      "packages/mcp/README.md",
      "packages/mcp/CHANGELOG.md",
      "packages/mcp/package.json",
      "packages/cli/README.md",
      "packages/cli/CHANGELOG.md",
      "packages/cli/package.json",
    ]) {
      const readme = readRepoFile(readmeRel);
      expect(readme, `${readmeRel} contains em dash`).not.toContain("\u2014");
    }

    const rootReadme = readRepoFile("README.md");
    const headingSlugs = new Set<string>();
    let inFence = false;
    for (const line of rootReadme.split(/\r?\n/)) {
      if (/^```/.test(line.trimStart())) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      if (!heading) continue;
      const slug = heading[1]
        .trim()
        .toLowerCase()
        .replace(/[`*_~]/g, "")
        .replace(/[^a-z0-9\s-]/g, "")
        .replace(/\s/g, "-");
      headingSlugs.add(slug);
    }
    for (const anchor of rootReadme.matchAll(/\]\(#([a-z0-9-]+)\)/g)) {
      expect(
        headingSlugs.has(anchor[1]),
        `README.md link #${anchor[1]} must match an existing heading`,
      ).toBe(true);
    }
  });

  it("keeps high-volume logs and ticking countdowns out of live-region announcements", () => {
    const getAttr = (
      element: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
      name: string,
      sourceFile: ts.SourceFile,
    ): string | undefined => {
      for (const property of element.attributes.properties) {
        if (!ts.isJsxAttribute(property)) continue;
        if (property.name.getText(sourceFile) !== name) continue;
        const initializer = property.initializer;
        if (initializer && ts.isStringLiteral(initializer)) {
          return initializer.text;
        }
        if (
          initializer &&
          ts.isJsxExpression(initializer) &&
          initializer.expression &&
          ts.isStringLiteral(initializer.expression)
        ) {
          return initializer.expression.text;
        }
      }
      return undefined;
    };

    for (const relPath of collectSourceFiles("src")) {
      if (!relPath.endsWith(".tsx")) continue;
      const content = readRepoFile(relPath);
      const sourceFile = ts.createSourceFile(
        relPath,
        content,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      const visit = (
        node: ts.Node,
        elementStack: Array<ts.JsxOpeningElement | ts.JsxSelfClosingElement>,
      ) => {
        if (ts.isJsxElement(node)) {
          const opening = node.openingElement;
          if (getAttr(opening, "role", sourceFile) === "log") {
            expect(
              getAttr(opening, "aria-live", sourceFile),
              `${relPath} role="log" must set aria-live="off"`,
            ).toBe("off");
          }
          const nextStack = [...elementStack, opening];
          ts.forEachChild(node, (child) => visit(child, nextStack));
          return;
        }
        if (ts.isJsxSelfClosingElement(node)) {
          if (getAttr(node, "role", sourceFile) === "log") {
            expect(
              getAttr(node, "aria-live", sourceFile),
              `${relPath} role="log" must set aria-live="off"`,
            ).toBe("off");
          }
        }
        if (
          ts.isJsxExpression(node) &&
          node.expression?.getText(sourceFile) === "remainingSeconds"
        ) {
          const inStatusRegion = elementStack.some(
            (element) => getAttr(element, "role", sourceFile) === "status",
          );
          if (inStatusRegion) {
            const countdownElement = elementStack[elementStack.length - 1];
            expect(
              countdownElement &&
                getAttr(countdownElement, "aria-hidden", sourceFile),
              `${relPath} countdown inside role="status" must be aria-hidden`,
            ).toBe("true");
          }
        }
        ts.forEachChild(node, (child) => visit(child, elementStack));
      };
      visit(sourceFile, []);
    }
  });

  it("keeps hackathon.md free of email addresses and leaked key prefixes", () => {
    const hackathon = readRepoFile("hackathon.md");
    const emailMatches = (
      hackathon.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []
    ).filter((match) => !/^[^@]+@\d+\.\d+\.\d+$/.test(match));
    const secretMatches =
      hackathon.match(
        /\b(kbk_|dtn_|bl_|ibk_|bxd_|sk_|ghp_|npm_)[A-Za-z0-9_-]{8,}\b/g,
      ) ?? [];
    expect(emailMatches).toEqual([]);
    expect(secretMatches).toEqual([]);
  });

  it("keeps docsContent accurate against SDK defaults and Convex backend constants", () => {
    const pages = getDocsPages("https://demo.convex.site");
    const bySlug = new Map(pages.map((p) => [p.slug, p]));

    const sdkGuide = JSON.stringify(bySlug.get("sdk"));
    expect(sdkGuide).toContain(String(DEFAULT_WAIT_TIMEOUT_MS));
    expect(sdkGuide).toContain(String(DEFAULT_POLL_INTERVAL_MS));
    expect(sdkGuide).toContain(String(DEFAULT_REQUEST_TIMEOUT_MS));
    expect(sdkGuide).toContain(String(DEFAULT_SESSION_WAIT_TIMEOUT_MS));
    expect(sdkGuide).toContain(String(DEFAULT_MAX_RETRIES));

    const runnerSrc = readRepoFile("convex/sessionRunner.ts");
    expect(runnerSrc).toContain("POLL_ACTIVE_INTERVAL_MS = 2_000");
    expect(runnerSrc).toContain("POLL_BACKOFF_MID_MS = 5_000");
    expect(runnerSrc).toContain("POLL_BACKOFF_MAX_MS = 10_000");
    const sessionsGuide = JSON.stringify(bySlug.get("sessions"));
    expect(sessionsGuide).toContain("2s to 10s");
    expect(sessionsGuide).toContain("closed | killed | timed_out | failed");
    expect(sessionsGuide).not.toContain("closed | killed | reaped | failed");

    const validatorsSrc = readRepoFile("convex/validators.ts");
    expect(validatorsSrc).toContain('v.literal("timed_out")');
    expect(sessionsGuide).toContain("timed_out");

    const sessionsSrc = readRepoFile("convex/sessions.ts");
    expect(sessionsSrc).toContain("Math.min(Math.max(rawLimit, 1), 100)");
    const apiGuide = JSON.stringify(bySlug.get("api"));
    expect(apiGuide).toContain("max 100");
    expect(apiGuide).toContain("HTTP 202");
    expect(apiGuide).toContain("Header: Idempotency-Key?");
    expect(apiGuide).not.toContain("or JSON idempotencyKey");

    const executorSrc = readRepoFile("convex/providers/executor.ts");
    expect(executorSrc).toContain('failureClass === "infra"');
    const routingGuide = bySlug.get("routing");
    const failureSec = routingGuide?.sections.find(
      (s) => s.id === "failure-taxonomy",
    );
    const setupRow = failureSec?.blocks
      .find((b) => b.kind === "table")
      ?.rows.find((r) => r[0] === "setup");
    expect(setupRow?.[2]).toMatch(/^No\b/);

    const mcpGuide = JSON.stringify(bySlug.get("mcp"));
    const mcpReadme = readRepoFile("packages/mcp/README.md");
    expect(mcpGuide).toContain(MCP_SERVER_NAME);
    expect(mcpGuide).toContain("https://mcp.kubik.my.id");
    expect(mcpGuide).toContain("npx -y @kubik-dev/mcp");
    expect(mcpGuide).toContain("KUBIK_BASE_URL");
    expect(mcpGuide).toContain("KUBIK_ROUTING_POLICY");
    expect(mcpGuide).toContain("ALLOWED_HOSTS");
    expect(mcpGuide).toContain("ALLOWED_ORIGINS");
    expect(mcpGuide).toContain(String(MCP_CHARACTER_LIMIT));
    expect(mcpGuide).toContain(
      `${Math.round(MAX_INLINE_FILE_WRITE_BYTES / (1024 * 1024))} MiB`,
    );
    for (const envVar of REMOTE_BYOK_ENV_VARS) {
      expect(mcpGuide, `/docs/mcp must document ${envVar}`).toContain(envVar);
      expect(
        mcpReadme,
        `packages/mcp/README.md must document ${envVar}`,
      ).toContain(envVar);
    }
  });

  it("keeps /docs links valid, package licenses owned by Kubik, and copy free of internal jargon", () => {
    const docLinkFiles = [
      ...collectSourceFiles("src"),
      ...collectSourceFiles("workers/api-proxy/src"),
      ...collectSourceFiles("workers/mcp/src"),
      ...collectSourceFiles("packages/sdk/src"),
      ...collectSourceFiles("packages/mcp/src"),
      "README.md",
      "packages/sdk/README.md",
      "packages/mcp/README.md",
      "packages/cli/README.md",
    ];
    const docsPathPattern =
      /(?<![A-Za-z0-9._-])(?:https:\/\/kubik\.my\.id)?\/docs\/([A-Za-z0-9_-]+)/g;
    for (const relPath of docLinkFiles) {
      const content = readRepoFile(relPath);
      for (const match of content.matchAll(docsPathPattern)) {
        const slug = match[1];
        expect(
          parseDocPath(`/docs/${slug}`).notFoundSlug,
          `${relPath} references unknown docs path /docs/${slug}`,
        ).toBeNull();
      }
    }

    const jargonScanFiles = [
      ...collectSourceFiles("src"),
      ...collectSourceFiles("workers/api-proxy/src"),
      ...collectSourceFiles("workers/mcp/src"),
      "README.md",
      "packages/sdk/README.md",
      "packages/mcp/README.md",
    ];
    const forbiddenCopyPatterns: ReadonlyArray<{ label: string; rx: RegExp }> =
      [
        { label: "Mode B+", rx: /Mode B\+/ },
        { label: "Official SaaS", rx: /Official SaaS/ },
        { label: "compatibility alias", rx: /compatibility alias/ },
        { label: "bold-caiman-375", rx: /bold-caiman-375/ },
        { label: "sandbox backends", rx: /sandbox backends/i },
        { label: "background jobs", rx: /background jobs/i },
        { label: "Selection strategies", rx: /Selection strategies/i },
      ];
    for (const relPath of jargonScanFiles) {
      const content = readRepoFile(relPath);
      for (const { label, rx } of forbiddenCopyPatterns) {
        expect(
          content,
          `${relPath} must not contain internal/banned term "${label}"`,
        ).not.toMatch(rx);
      }
    }

    for (const licenseRel of [
      "LICENSE.txt",
      "packages/sdk/LICENSE.txt",
      "packages/mcp/LICENSE.txt",
    ]) {
      const license = readRepoFile(licenseRel);
      expect(
        license,
        `${licenseRel} must include Kubik copyright notice`,
      ).toContain("Copyright 2026 Kubik Contributors (mbayue/kubik)");
      expect(
        license,
        `${licenseRel} must not contain upstream Convex copyright notice`,
      ).not.toContain("Convex, Inc.");
    }

    const vercelIgnoreLines = readRepoFile(".vercelignore")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(vercelIgnoreLines).toContain("/docs");
    const unanchoredDocsRules = vercelIgnoreLines.filter(
      (line) =>
        !line.startsWith("!") &&
        /(?:^|\/)docs(?:\/|$)/.test(line) &&
        !/^\/docs(?:\/|$)/.test(line),
    );
    expect(
      unanchoredDocsRules,
      `.vercelignore contains non-root-anchored docs rules that can strip src/lib/docs/: ${unanchoredDocsRules.join(", ")}`,
    ).toEqual([]);

    expect(matchesVercelIgnoreRule("docs", "src/lib/docs/api.ts")).toBe(true);
    expect(matchesVercelIgnoreRule("docs/", "src/lib/docs/api.ts")).toBe(true);
    expect(matchesVercelIgnoreRule("docs/*", "src/lib/docs/api.ts")).toBe(true);
    expect(matchesVercelIgnoreRule("**/docs", "src/lib/docs/api.ts")).toBe(
      true,
    );
    expect(matchesVercelIgnoreRule("/docs", "src/lib/docs/api.ts")).toBe(false);
    expect(matchesVercelIgnoreRule("/docs", "docs/adr/0001.md")).toBe(true);

    const buildInputs = [
      ...collectAllFiles("src"),
      ...collectAllFiles("packages/sdk/src"),
      ...collectAllFiles("packages/mcp/src"),
      ...collectAllFiles("convex"),
      ...collectAllFiles("public"),
      "index.html",
      "package.json",
      "vite.config.ts",
      "vercel.json",
      "tsconfig.json",
      "tsconfig.app.json",
      "tsconfig.node.json",
      "packages/sdk/package.json",
      "packages/sdk/tsconfig.json",
      "packages/sdk/tsconfig.build.json",
      "packages/mcp/package.json",
      "packages/mcp/tsconfig.json",
      "packages/mcp/tsconfig.build.json",
    ];
    const ignoredBuildInputs: string[] = [];
    for (const rule of vercelIgnoreLines) {
      if (rule.startsWith("!")) continue;
      for (const file of buildInputs) {
        if (matchesVercelIgnoreRule(rule, file)) {
          ignoredBuildInputs.push(`${rule} matches ${file}`);
        }
      }
    }
    expect(
      ignoredBuildInputs,
      `.vercelignore rules must not exclude build inputs:\n${ignoredBuildInputs.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps Race example provider arrays within the 2 to 4 distinct Providers a Race accepts", () => {
    for (const relPath of [
      "src/lib/docs/sdk.ts",
      "src/components/RoutingSdkView.tsx",
    ]) {
      const examples = Array.from(
        readRepoFile(relPath).matchAll(/\bproviders:\s*\[([^\]]*)\]/g),
      );
      expect(examples.length, `${relPath} must keep a Race example`).toBe(1);
      const ids = Array.from(examples[0][1].matchAll(/["']([a-z]+)["']/g)).map(
        (match) => match[1],
      );
      expect(
        new Set(ids).size,
        `${relPath} Race example must list distinct providers`,
      ).toBe(ids.length);
      for (const id of ids) {
        expect(
          PROVIDER_CATALOG.some((provider) => provider.id === id),
          `${relPath} Race example uses unknown Provider "${id}"`,
        ).toBe(true);
      }
      expect(
        ids.length,
        `${relPath} Race example must list 2 to 4 providers (convex/races.ts)`,
      ).toBeGreaterThanOrEqual(2);
      expect(
        ids.length,
        `${relPath} Race example must list 2 to 4 providers (convex/races.ts)`,
      ).toBeLessThanOrEqual(4);
    }
  });

  it("keeps every cloud Provider's real BYOK headers in Convex HTTP, the MCP package and the MCP Worker", () => {
    expect(CLOUD_PROVIDERS.length).toBeGreaterThan(0);

    /**
     * The BYOK header contract one Provider exposes over HTTP. Single-key
     * Providers accept `x-kubik-<id>-key`; modal authenticates with a
     * two-header token pair plus an optional, non-secret environment header;
     * vercel authenticates with a token plus required team and project IDs;
     * sprites takes one Fly.io Sprites organization token under `spritesToken`.
     */
    const byokHeaderContract = (
      id: string,
    ): Array<{ field: string; header: string; secret: boolean }> =>
      id === "modal"
        ? [
            {
              field: "modalTokenId",
              header: "x-kubik-modal-token-id",
              secret: true,
            },
            {
              field: "modalTokenSecret",
              header: "x-kubik-modal-token-secret",
              secret: true,
            },
            {
              field: "modalEnvironment",
              header: "x-kubik-modal-environment",
              secret: false,
            },
          ]
        : id === "vercel"
          ? [
              {
                field: "vercelToken",
                header: "x-kubik-vercel-token",
                secret: true,
              },
              {
                field: "vercelTeamId",
                header: "x-kubik-vercel-team-id",
                secret: false,
              },
              {
                field: "vercelProjectId",
                header: "x-kubik-vercel-project-id",
                secret: false,
              },
            ]
          : id === "sprites"
            ? [
                {
                  field: "spritesToken",
                  header: "x-kubik-sprites-key",
                  secret: true,
                },
              ]
            : [
                {
                  field: `${id}ApiKey`,
                  header: `x-kubik-${id}-key`,
                  secret: true,
                },
              ];

    const httpSource = readRepoFile("convex/http.ts");
    const headerMapSources = [
      "packages/mcp/src/http.ts",
      "workers/mcp/src/handler.ts",
    ].map((relPath) => {
      const map = /const BYOK_HEADER_MAP\b[\s\S]*?=\s*\[([\s\S]*?)\];/.exec(
        readRepoFile(relPath),
      )?.[1];
      expect(map, `${relPath} must define BYOK_HEADER_MAP`).toBeDefined();
      return { relPath, map: map ?? "" };
    });
    for (const { id } of CLOUD_PROVIDERS) {
      for (const { field, header, secret } of byokHeaderContract(id)) {
        expect(
          httpSource,
          `convex/http.ts must read the "${header}" request header for Provider ${id}`,
        ).toContain(`"${header}"`);
        for (const { relPath, map } of headerMapSources) {
          const entry = new RegExp(
            `\\[\\s*"${field}"\\s*,\\s*"${header}"\\s*,\\s*${secret}\\s*\\]`,
            "i",
          );
          expect(
            entry.test(map),
            `${relPath} BYOK_HEADER_MAP must map ${field} to ${header} as a ${secret ? "secret" : "non-secret"} header`,
          ).toBe(true);
        }
      }
    }
  });

  it("never accepts Docker daemon headers over HTTP", () => {
    for (const file of [
      "convex/http.ts",
      "packages/mcp/src/http.ts",
      "workers/mcp/src/handler.ts",
    ]) {
      expect(readRepoFile(file), file).not.toMatch(/x-kubik-docker/i);
    }
    expect(byokHeaderNames().join(",")).not.toMatch(/x-kubik-docker/i);
  });

  it("keeps the key-prefix redaction regex identical across Convex, Sentry, MCP and CLI redaction", () => {
    const keyPrefixLiteral = /\/\(\?<!\[A-Za-z0-9\]\)\(\?:.*?\/[dgimsuvy]*/;
    const extracted = [
      "convex/http.ts",
      "convex/providers/sentry.ts",
      "src/lib/sentry.ts",
      "packages/mcp/src/redact.ts",
      "packages/cli/src/redact.ts",
      "packages/sdk/src/providers/adapter.ts",
      "packages/sdk/src/providers/streamRedactor.ts",
    ].map((relPath) => {
      const literal = keyPrefixLiteral.exec(readRepoFile(relPath))?.[0];
      expect(
        literal,
        `${relPath} must define the key-prefix redaction regex`,
      ).toBeDefined();
      return { relPath, literal };
    });
    const [reference, ...rest] = extracted;
    expect(reference.literal).toBeDefined();
    for (const { relPath, literal } of rest) {
      expect(
        literal,
        `${relPath} key-prefix redaction regex must match ${reference.relPath}`,
      ).toBe(reference.literal);
    }
  });

  it("keeps the full string redaction chain identical between convex/providers/sentry.ts and src/lib/sentry.ts", () => {
    const extractChain = (relPath: string): string => {
      const src = readRepoFile(relPath).replace(/\r\n/g, "\n");
      const match =
        /scrubbed = scrubbed\.replace\(\n\s*\/Bearer[\s\S]*?\n\s*return scrubbed;/.exec(
          src,
        );
      expect(
        match,
        `${relPath} must contain the shared scrubbed.replace chain`,
      ).not.toBeNull();
      return match![0];
    };
    expect(extractChain("src/lib/sentry.ts")).toBe(
      extractChain("convex/providers/sentry.ts"),
    );
  });
  it("never passes env or secrets into ctx.scheduler.runAfter for pollSessionCommand", () => {
    const runnerSrc = readRepoFile("convex/sessionRunner.ts");
    // Find every ctx.scheduler.runAfter call that targets pollSessionCommand
    // and assert its args object carries only identifiers, never env/secrets.
    const runAfterCalls = Array.from(
      runnerSrc.matchAll(
        /ctx\.scheduler\.runAfter\(\s*[\w.]+,\s*internal\.sessionRunner\.pollSessionCommand,\s*\{([^}]*)\}/g,
      ),
    );
    expect(
      runAfterCalls.length,
      "expected at least one pollSessionCommand runAfter call",
    ).toBeGreaterThan(0);
    for (const call of runAfterCalls) {
      const argsBody = call[1];
      expect(
        argsBody,
        "pollSessionCommand scheduled args must not contain env",
      ).not.toMatch(/\benv\b/);
      expect(
        argsBody,
        "pollSessionCommand scheduled args must not contain secrets",
      ).not.toMatch(/\bsecrets\b/);
    }
  });

  it("keeps Preview token redaction patterns in every telemetry and HTTP helper", () => {
    const sources = [
      "convex/providers/sentry.ts",
      "convex/http.ts",
      "src/lib/sentry.ts",
      "packages/mcp/src/redact.ts",
      "packages/cli/src/redact.ts",
      "packages/sdk/src/providers/adapter.ts",
      "packages/sdk/src/providers/streamRedactor.ts",
    ];
    const requiredPatterns = [
      String.raw`/((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\s"']+)/gi`,
      String.raw`/((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)\s*[:=]\s*)([^\s,;"'}]+)/gi`,
      String.raw`/((?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)\s*[:=]\s*)([^\s,;"'}]+)/gi`,
      // Fly.io Sprites: the single BYOK header, the `FlyV1` scheme and the
      // length-guarded `fm2_` macaroon prefix.
      String.raw`/((?:x-kubik-sprites-key)\s*[:=]\s*)([^\s,;"'}]+)/gi`,
      String.raw`/FlyV1\s+\S+/gi`,
      String.raw`fm2_[A-Za-z0-9+\u002f=_-]{20,}`,
      String.raw`/(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:daytonaproxy\d+\.net|instabox\.tech)\b)/gi`,
      "x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id",
      "spritesToken",
    ];

    for (const relPath of sources) {
      const source = readRepoFile(relPath);
      for (const pattern of requiredPatterns) {
        expect(source, relPath).toContain(pattern);
      }
    }
    const worker = readRepoFile("workers/mcp/src/handler.ts");
    expect(worker).toMatch(
      /import\s*\{[^}]*\bredactSensitiveText\b[^}]*\}\s*from\s*"@kubik-dev\/mcp\/server"/,
    );
    expect(worker).toContain("redactSensitiveText(");
  });

  it("preserves modifier/middle clicks on SPA navigation links via isPlainLeftClick", () => {
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(true);
    expect(
      isPlainLeftClick({
        button: 1,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: true,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: true,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: true,
      }),
    ).toBe(false);
    expect(
      isPlainLeftClick({
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        defaultPrevented: true,
      }),
    ).toBe(false);
  });

  describe("agent-readable docs", () => {
    const readLf = (relPath: string): string =>
      readRepoFile(relPath).replace(/\r\n/g, "\n");
    const generated = generateAgentDocs();
    const EM_DASH = "\u2014";
    const bannedTerms: ReadonlyArray<RegExp> = [
      /Mode B\+/,
      /Official SaaS/,
      /compatibility alias/,
      /bold-caiman-375/,
      /sandbox backends/i,
      /background jobs/i,
      /Selection strategies/i,
    ];

    type OpenApiDoc = {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<
        string,
        Record<
          string,
          {
            operationId: string;
            parameters?: Array<{ $ref?: string; name?: string }>;
            responses: Record<string, unknown>;
            requestBody?: { content: Record<string, { schema: unknown }> };
          }
        >
      >;
      components: {
        securitySchemes: Record<string, { type: string; scheme?: string }>;
        parameters: Record<string, { name: string; in: string }>;
        schemas: Record<string, unknown>;
        responses: Record<string, unknown>;
      };
    };

    /** Routes registered in convex/http.ts, as OpenAPI `[method, path]` pairs. */
    function deriveHttpRoutes(): Array<[string, string]> {
      const source = readRepoFile("convex/http.ts");
      const routes = new Set<string>();
      const add = (method: string, routePath: string) =>
        routes.add(`${method.toLowerCase()} ${routePath}`);

      // Static `path: "/v1/..."` registrations with their method.
      for (const match of source.matchAll(
        /path:\s*"(\/v1\/[^"]+)",\s*method:\s*"(GET|POST|PUT)"/g,
      )) {
        add(match[2], match[1]);
      }
      // Prefix registrations dispatch to sub-routes; enumerate them from the
      // regex literals and slice() calls inside the handlers.
      for (const match of source.matchAll(
        /pathPrefix:\s*"\/v1\/(runs|races)\/",\s*method:\s*"GET"/g,
      )) {
        add("GET", `/v1/${match[1]}/{id}`);
      }
      add("GET", "/v1/sessions/{id}");
      for (const match of source.matchAll(
        /\/\^\\\/v1\\\/(runs|sessions)\\\/\(\[\^\/\]\+\)((?:\\\/[a-z|()]+|\\\/\(\[\^\/\]\+\))*)\$\/\.exec/g,
      )) {
        const segments = match[2]
          .split("\\/")
          .filter(Boolean)
          .map((segment) =>
            segment === "([^/]+)"
              ? ["{commandId}"]
              : segment.replace(/[()]/g, "").split("|"),
          );
        let combos: string[][] = [[]];
        for (const options of segments) {
          combos = combos.flatMap((prefix) =>
            options.map((option) => [...prefix, option]),
          );
        }
        for (const combo of combos) {
          const subPath = combo.length > 0 ? `/${combo.join("/")}` : "";
          routes.add(`* /v1/${match[1]}/{id}${subPath}`);
        }
      }
      return [...routes].map((entry): [string, string] => {
        const [method, routePath] = entry.split(" ");
        return [method, routePath];
      });
    }

    it("keeps public/ agent docs in sync with scripts/generate-agent-docs.ts and covers all 8 guides", () => {
      const slugs = getDocsPages(API_ORIGIN).map((page) => page.slug);
      expect(slugs).toHaveLength(8);
      const paths = generated.map((file) => file.path);
      expect(paths).toContain("public/llms.txt");
      expect(paths).toContain("public/llms-full.txt");
      expect(paths).toContain("public/openapi.json");
      for (const slug of slugs) {
        expect(paths, `missing generated guide ${slug}`).toContain(
          `public/docs/${slug}.md`,
        );
      }
      expect(generated).toHaveLength(slugs.length + 3);
      for (const file of generated) {
        expect(
          readLf(file.path),
          `${file.path} is stale; run bun run docs:generate`,
        ).toBe(file.content);
      }

      const llms = readLf("public/llms.txt");
      for (const slug of slugs) {
        expect(llms).toContain(`https://kubik.my.id/docs/${slug}.md`);
      }
      expect(llms).toContain("https://kubik.my.id/llms-full.txt");
      expect(llms).toContain("https://kubik.my.id/openapi.json");
      expect(llms).toContain("/v1/plan");

      const full = readLf("public/llms-full.txt");
      for (const page of getDocsPages(API_ORIGIN)) {
        expect(full).toContain(`# ${page.title}`);
      }
      expect(readLf("public/docs/api.md")).toContain("POST /v1/plan");
      expect(readLf("public/docs/routing.md")).toContain(
        "capabilities_unsupported",
      );
      expect(readLf("public/docs/sdk.md")).toContain("kubik.plan()");
      expect(readLf("public/docs/mcp.md")).toContain("kubik_plan");
    });

    it("publishes a valid OpenAPI 3.1.0 document covering every /v1 route and BYOK header", () => {
      const doc = JSON.parse(readRepoFile("public/openapi.json")) as OpenApiDoc;
      expect(doc).toEqual(buildOpenApi());
      expect(doc.openapi).toBe("3.1.0");
      expect(doc.info.title).toBeTruthy();
      expect(doc.info.version).toBeTruthy();
      expect(doc.components.securitySchemes.BearerAuth).toMatchObject({
        type: "http",
        scheme: "bearer",
      });
      expect(doc.components.parameters.IdempotencyKey.name).toBe(
        "Idempotency-Key",
      );

      const operationIds = new Set<string>();
      for (const [routePath, methods] of Object.entries(doc.paths)) {
        expect(routePath.startsWith("/v1/")).toBe(true);
        for (const [method, operation] of Object.entries(methods)) {
          expect(["get", "post", "put"]).toContain(method);
          expect(
            operationIds.has(operation.operationId),
            `duplicate operationId ${operation.operationId}`,
          ).toBe(false);
          operationIds.add(operation.operationId);
          expect(Object.keys(operation.responses).length).toBeGreaterThan(0);
        }
      }

      // Every $ref resolves inside the document.
      const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"(#\/[^"]+)"/g)];
      expect(refs.length).toBeGreaterThan(0);
      for (const [, pointer] of refs) {
        let node: unknown = doc;
        for (const part of pointer.slice(2).split("/")) {
          node = (node as Record<string, unknown> | undefined)?.[part];
        }
        expect(node, `unresolved $ref ${pointer}`).toBeDefined();
      }

      const derivedRoutes = deriveHttpRoutes();
      expect(
        new Set(derivedRoutes.map(([, routePath]) => routePath)).size,
      ).toBeGreaterThanOrEqual(16);
      for (const [method, routePath] of derivedRoutes) {
        if (method === "*") {
          expect(
            doc.paths[routePath],
            `openapi.json is missing ${routePath}`,
          ).toBeDefined();
        } else {
          expect(
            doc.paths[routePath]?.[method],
            `openapi.json is missing ${method.toUpperCase()} ${routePath}`,
          ).toBeDefined();
        }
      }
      expect(Object.keys(doc.paths)).toContain("/v1/plan");
      expect(doc.paths["/v1/plan"].post.operationId).toBe("plan");

      const schemaText = JSON.stringify(doc.components.schemas);
      expect(schemaText).toContain("capabilities_unsupported");
      for (const name of [
        "RunRequest",
        "RaceRequest",
        "SessionRequest",
        "PlanRequest",
      ]) {
        expect(
          JSON.stringify(doc.components.schemas[name]),
          `${name} must accept require`,
        ).toContain('"require"');
      }

      const headerNames = new Set(
        Object.values(doc.components.parameters).map((param) => param.name),
      );
      for (const provider of CLOUD_PROVIDERS) {
        for (const header of providerByokHeaderNames(provider.id)) {
          expect(
            headerNames,
            `missing BYOK header ${header} for Provider ${provider.id}`,
          ).toContain(header);
        }
      }
      for (const header of byokHeaderNames()) {
        expect(headerNames).toContain(header);
        expect(readRepoFile("convex/http.ts").toLowerCase()).toContain(
          header.toLowerCase(),
        );
      }
      // Fly.io Sprites is a single-header Provider on the standard convention.
      expect(CLOUD_PROVIDERS.map((provider) => provider.id)).toContain(
        "sprites",
      );
      expect(providerByokHeaderNames("sprites")).toEqual([
        "X-Kubik-Sprites-Key",
      ]);
      expect(
        JSON.stringify(doc.components.schemas.ProviderId),
        "ProviderId enum must list sprites",
      ).toContain('"sprites"');
      expect(
        readRepoFile("convex/http.ts").toLowerCase(),
        "convex/http.ts CORS must allow X-Kubik-Sprites-Key",
      ).toContain("x-kubik-sprites-key");
    });

    it("describes command starts, nullable Providers, Plan reasons and throttling accurately in OpenAPI", () => {
      type Operation = { responses: Record<string, unknown> };
      const doc = JSON.parse(readRepoFile("public/openapi.json")) as {
        paths: Record<string, Record<string, Operation>>;
        components: {
          schemas: Record<
            string,
            { properties?: Record<string, unknown>; required?: string[] }
          >;
        };
      };

      const started = doc.paths["/v1/sessions/{id}/commands"].post.responses;
      for (const status of ["200", "202"]) {
        expect(JSON.stringify(started[status])).toContain(
          "#/components/schemas/SessionCommandStarted",
        );
      }
      const planOk = doc.paths["/v1/plan"].post.responses["200"];
      expect(planOk, "POST /v1/plan must document 200").toBeDefined();
      expect(JSON.stringify(planOk)).toContain("#/components/schemas/Plan");
      expect(doc.components.schemas.Plan.properties?.ok).toEqual({
        type: "boolean",
      });
      expect(doc.components.schemas.SessionCommandStarted.required).toEqual([
        "commandId",
        "commandNumber",
        "status",
        "deduplicated",
      ]);

      for (const name of ["RunRequest", "SessionRequest", "PlanRequest"]) {
        expect(
          JSON.stringify(doc.components.schemas[name].properties?.provider),
          `${name}.provider must accept null`,
        ).toContain('"type":"null"');
      }

      expect(JSON.stringify(doc.components.schemas.Plan)).toContain(
        "byok_required",
      );
      expect(JSON.stringify(doc.components.schemas.PlanWalkEntry)).toContain(
        "byok_required",
      );

      const unthrottled: Array<[string, string]> = [
        ["/v1/providers", "get"],
        ["/v1/route-preview", "post"],
        ["/v1/plan", "post"],
        ["/v1/runs/{id}", "get"],
        ["/v1/races/{id}", "get"],
        ["/v1/sessions", "get"],
        ["/v1/sessions/{id}", "get"],
        ["/v1/sessions/{id}/files", "get"],
      ];
      for (const [routePath, method] of unthrottled) {
        expect(
          Object.keys(doc.paths[routePath][method].responses),
          `${method.toUpperCase()} ${routePath} is not throttled`,
        ).not.toContain("429");
      }
      const throttled: Array<[string, string]> = [
        ["/v1/sessions/{id}/preview", "post"],
        ["/v1/runs", "post"],
        ["/v1/races", "post"],
        ["/v1/sessions", "post"],
        ["/v1/sessions/{id}/commands", "post"],
      ];
      for (const [routePath, method] of throttled) {
        expect(
          Object.keys(doc.paths[routePath][method].responses),
          `${method.toUpperCase()} ${routePath} is throttled`,
        ).toContain("429");
      }
    });
    it("documents env/secrets on Session endpoints and envNames/secretNames on Session and Command schemas in OpenAPI", () => {
      const doc = JSON.parse(readRepoFile("public/openapi.json")) as {
        paths: Record<
          string,
          Record<
            string,
            {
              requestBody?: {
                content: Record<string, { schema: { $ref?: string } }>;
              };
            }
          >
        >;
        components: {
          schemas: Record<string, { properties?: Record<string, unknown> }>;
        };
      };

      // env and secrets must be documented on the 3 Session endpoints.
      const endpointSchemas: Array<[string, string]> = [
        ["/v1/sessions", "SessionRequest"],
        ["/v1/sessions/{id}/exec", "ExecRequest"],
        ["/v1/sessions/{id}/commands", "CommandRequest"],
      ];
      for (const [routePath, schemaName] of endpointSchemas) {
        const operation = doc.paths[routePath]?.post;
        expect(
          operation,
          `openapi.json is missing POST ${routePath}`,
        ).toBeDefined();
        const bodyRef =
          operation?.requestBody?.content["application/json"]?.schema?.$ref;
        expect(bodyRef, `POST ${routePath} must reference ${schemaName}`).toBe(
          `#/components/schemas/${schemaName}`,
        );
        const props = doc.components.schemas[schemaName]?.properties ?? {};
        expect(props, `${schemaName} must document env`).toHaveProperty("env");
        expect(props, `${schemaName} must document secrets`).toHaveProperty(
          "secrets",
        );
      }

      // envNames and secretNames must be documented on SessionInfo and
      // SessionCommandInfo.
      for (const schemaName of ["SessionInfo", "SessionCommandInfo"]) {
        const props = doc.components.schemas[schemaName]?.properties ?? {};
        expect(props, `${schemaName} must document envNames`).toHaveProperty(
          "envNames",
        );
        expect(props, `${schemaName} must document secretNames`).toHaveProperty(
          "secretNames",
        );
      }
    });

    it("keeps generated agent docs free of em dashes and banned internal terms", () => {
      for (const relPath of [
        ...generated.map((file) => file.path),
        "scripts/generate-agent-docs.ts",
      ]) {
        const content = readRepoFile(relPath);
        expect(content, `${relPath} contains em dash`).not.toContain(EM_DASH);
        for (const rx of bannedTerms) {
          expect(
            content,
            `${relPath} must not contain internal/banned term ${rx}`,
          ).not.toMatch(rx);
        }
      }
    });

    it("serves agent docs with the right Content-Type and CORS headers without weakening the CSP rule", () => {
      const vercelConfig = JSON.parse(readRepoFile("vercel.json")) as {
        headers: Array<{
          source: string;
          headers: Array<{ key: string; value: string }>;
        }>;
      };
      const rulesFor = (source: string) =>
        vercelConfig.headers.filter((rule) => rule.source === source);
      const headerValue = (source: string, key: string) =>
        rulesFor(source)
          .flatMap((rule) => rule.headers)
          .find((h) => h.key.toLowerCase() === key.toLowerCase())?.value;

      const guideSlugs = getDocsPages(API_ORIGIN).map((page) => page.slug);
      const docsMarkdownSource = vercelConfig.headers
        .map((rule) => rule.source)
        .find((source) => source.startsWith("/docs/("));
      expect(docsMarkdownSource, "missing /docs/<slug>.md header rule").toBe(
        `/docs/(quickstart|api|routing|sessions|providers|sdk|mcp|security)\\.md`,
      );
      expect(
        [
          ...(docsMarkdownSource?.match(/\(([^)]+)\)/)?.[1].split("|") ?? []),
        ].sort(),
      ).toEqual([...guideSlugs].sort());
      for (const source of [
        "/llms.txt",
        "/llms-full.txt",
        docsMarkdownSource ?? "",
      ]) {
        expect(headerValue(source, "Content-Type")).toBe(
          "text/markdown; charset=utf-8",
        );
      }
      expect(headerValue("/openapi.json", "Content-Type")).toBe(
        "application/json; charset=utf-8",
      );
      expect(headerValue("/openapi.json", "Access-Control-Allow-Origin")).toBe(
        "*",
      );
      // The header rule is anchored to the 8 guide slugs, so other paths keep their own Content-Type.
      const docsMarkdownRule = new RegExp(`^${docsMarkdownSource ?? ""}$`);
      for (const slug of guideSlugs) {
        expect(docsMarkdownRule.test(`/docs/${slug}.md`)).toBe(true);
      }
      // Every guide on disk must be anchored in the header rule, and the rule
      // must not list slugs that have no file.
      const onDiskGuides = fs
        .readdirSync(path.join(REPO_ROOT, "public/docs"))
        .filter((name) => name.endsWith(".md"))
        .map((name) => name.slice(0, -".md".length))
        .sort();
      const anchoredGuides = [
        ...(docsMarkdownSource?.match(/\(([^)]+)\)/)?.[1].split("|") ?? []),
      ].sort();
      expect(onDiskGuides).toEqual(anchoredGuides);
      // Only the anchored alternation may own a markdown path; wildcard
      // markdown rules such as `(.+)\\.md` or `*\\.md` are banned.
      const markdownRuleSources = vercelConfig.headers
        .map((rule) => rule.source)
        .filter((source) => /\.md/.test(source));
      expect(markdownRuleSources).toEqual([docsMarkdownSource]);
      expect(markdownRuleSources.join("\n")).not.toMatch(/\(\.\+\)\\\.md/);
      expect(markdownRuleSources.join("\n")).not.toMatch(/\*\\\.md/);
      for (const other of [
        "/docs/unknown.md",
        "/docs/api/extra.md",
        "/docs/api.mdx",
        "/robots.txt",
      ]) {
        expect(docsMarkdownRule.test(other)).toBe(false);
      }
      expect(guideSlugs).toHaveLength(8);

      // The catch-all rule still pins the security headers and CSP.
      const catchAll = headerValue("/(.*)", "Content-Security-Policy");
      expect(catchAll).toContain("default-src 'self'");
      expect(headerValue("/(.*)", "X-Content-Type-Options")).toBe("nosniff");
      for (const rule of vercelConfig.headers) {
        if (rule.source !== "/(.*)") {
          expect(
            rule.headers.some(
              (h) => h.key.toLowerCase() === "content-security-policy",
            ),
          ).toBe(false);
        }
      }
    });

    it("masks host-embedded preview subdomain tokens in docs and generated public files", () => {
      const unmaskedHostPattern =
        /\b\d+-[a-z0-9]{8,}\.(?:daytonaproxy\d+\.net|instabox\.tech)\b/i;
      const roots = [
        path.join(REPO_ROOT, "docs"),
        path.join(REPO_ROOT, "public"),
      ];
      const files: string[] = [];
      const walk = (dir: string) => {
        if (!fs.existsSync(dir)) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else if (/\.(?:md|txt|json)$/i.test(entry.name)) {
            files.push(full);
          }
        }
      };
      for (const root of roots) walk(root);
      expect(files.length).toBeGreaterThan(0);

      for (const file of files) {
        const text = fs.readFileSync(file, "utf8");
        expect(text, path.relative(REPO_ROOT, file)).not.toMatch(
          unmaskedHostPattern,
        );
      }
    });
  });

  it("keeps workspace runtime version constants and @kubik-dev/sdk dependency ranges aligned", () => {
    const sdkPkg = JSON.parse(readRepoFile("packages/sdk/package.json")) as {
      version: string;
    };
    const mcpPkg = JSON.parse(readRepoFile("packages/mcp/package.json")) as {
      version: string;
      dependencies: Record<string, string>;
    };
    const cliPkg = JSON.parse(readRepoFile("packages/cli/package.json")) as {
      version: string;
      dependencies: Record<string, string>;
    };

    const mcpConstants = readRepoFile("packages/mcp/src/constants.ts");
    const cliConstants = readRepoFile("packages/cli/src/constants.ts");

    expect(mcpConstants).toContain(
      `export const SERVER_VERSION = "${mcpPkg.version}";`,
    );
    expect(cliConstants).toContain(
      `export const CLI_VERSION = "${cliPkg.version}";`,
    );

    const expectedSdkRange = `^${sdkPkg.version}`;
    expect(mcpPkg.dependencies["@kubik-dev/sdk"]).toBe(expectedSdkRange);
    expect(cliPkg.dependencies["@kubik-dev/sdk"]).toBe(expectedSdkRange);
  });

  it("keeps self-hosting Dockerfiles hardened, base docker-compose.yml socket-free, and bootstrap env allowlist synced with convex.config.ts", () => {
    const dockerignore = readRepoFile(".dockerignore");
    expect(dockerignore).toContain(".env");
    expect(dockerignore).toContain(".env.*");
    expect(dockerignore).toContain("node_modules");

    for (const file of ["Dockerfile", "docker/Dockerfile.mcp"]) {
      const text = readRepoFile(file);
      const fromStages = text.match(/^FROM\s+.+\s+AS\s+\S+/gim) ?? [];
      expect(
        fromStages.length,
        `${file} must be multi-stage`,
      ).toBeGreaterThanOrEqual(2);
      expect(text, `${file} must run as a non-root USER`).toMatch(
        /^USER\s+(?!root\b)\S+/m,
      );
      expect(text, `${file} must define a HEALTHCHECK`).toMatch(
        /^HEALTHCHECK\s+/m,
      );
    }

    const compose = readRepoFile("docker-compose.yml");
    expect(compose).not.toContain("docker.sock");
    expect(compose).not.toContain("ghcr.io/get-convex/");
    expect(compose).toContain("ghcr.io/convex/convex-backend:");
    expect(compose).toContain("no-new-privileges:true");
    expect(compose).toContain("read_only: true");
    // Every published host port in base docker-compose.yml must bind to 127.0.0.1.
    const portMappings = compose.match(/^\s*-\s*"[^"]*:\d+"/gm) ?? [];
    expect(portMappings.length).toBeGreaterThan(0);
    for (const mapping of portMappings) {
      expect(mapping, "published port must bind loopback by default").toContain(
        "127.0.0.1:",
      );
    }

    const convexConfig = readRepoFile("convex/convex.config.ts");
    const bootstrapSource = readRepoFile("scripts/self-host-bootstrap.ts");
    const declaredConvexEnvKeys = [
      ...convexConfig.matchAll(/^\s*([A-Z][A-Z0-9_]+):\s*v\.optional/gm),
    ].map((m) => m[1]);
    expect(declaredConvexEnvKeys.length).toBeGreaterThan(0);
    for (const key of declaredConvexEnvKeys) {
      expect(
        bootstrapSource,
        `self-host-bootstrap allowlist must include ${key}`,
      ).toContain(`"${key}"`);
    }
  });
});
