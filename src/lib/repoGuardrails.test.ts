// @vitest-environment node
import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript";
import { describe, expect, it } from "vitest";
import { isInEmDashScope } from "../../scripts/em-dash-scope";
import {
  findOverlongUnreleasedBlocks,
  MAX_UNRELEASED_BLOCK_CHARS,
} from "../../scripts/changelog-blocks";
import { extractDocumentedRoutingChain } from "../../scripts/readmeRoutingChain";
import {
  DEFAULT_MAX_RETRIES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_ROUTING_CHAIN,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  PROVIDER_CATALOG,
} from "../../packages/sdk/src/index";
import {
  isSensitiveKey,
  redactDeep,
  redactSensitiveText,
} from "../../packages/sdk/src/redaction";
import {
  buildByokHeaders,
  BYOK_CORS_ALLOW_HEADERS,
  collectByokSecretValues,
  extractByokFromEnv,
  extractByokHeaders,
  getProviderByokHeaderNames,
  getProviderByokSpec,
  PROVIDER_BYOK_SPECS,
} from "../../packages/sdk/src/byok";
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
    expect(themeColorMeta).toMatch(/\bcontent="#fcf4e2"/i);
    const themeInit = readRepoFile("public/theme-init.js");
    const themeModule = readRepoFile("src/lib/theme.ts");
    for (const color of ["#fcf4e2", "#ffdcc0", "#0b1540"]) {
      expect(themeInit).toContain(color);
      expect(themeModule).toContain(color);
      expect(html).toContain(color);
    }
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
      expect(isInEmDashScope(relPath), relPath).toBe(true);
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
      expect(isInEmDashScope(relPath), relPath).toBe(true);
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
      expect(isInEmDashScope(readmeRel), readmeRel).toBe(true);
      const readme = readRepoFile(readmeRel);
      expect(readme, `${readmeRel} contains em dash`).not.toContain("\u2014");
    }

    expect(isInEmDashScope("scripts/generate-agent-docs.ts")).toBe(true);
    expect(isInEmDashScope("packages/cli/package.json")).toBe(true);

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

  it("keeps every hand-written default routing chain equal to DEFAULT_ROUTING_CHAIN", () => {
    const chain = DEFAULT_ROUTING_CHAIN.join(",");
    for (const readme of ["packages/cli/README.md", "packages/mcp/README.md"]) {
      const documented = extractDocumentedRoutingChain(readRepoFile(readme));
      if (documented === null) {
        throw new Error(
          `${readme} must document KUBIK_ROUTING_CHAIN as a backticked failover order chain`,
        );
      }
      // Equality, not containment: an appended Provider must fail the check.
      expect(documented, `${readme} must document the live default chain`).toBe(
        chain,
      );
    }
  });

  it("keeps unreleased changelog text blocks at most 400 characters", () => {
    for (const pkg of ["sdk", "mcp", "cli"]) {
      const relPath = `packages/${pkg}/CHANGELOG.md`;
      const overlong = findOverlongUnreleasedBlocks(readRepoFile(relPath));
      if (overlong === null) {
        throw new Error(`${relPath} has no "## Unreleased" heading`);
      }
      expect(
        overlong,
        `${relPath} has unreleased blocks over ${MAX_UNRELEASED_BLOCK_CHARS} characters (line, length): ${JSON.stringify(overlong)}`,
      ).toEqual([]);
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

  it("derives every cloud Provider's BYOK contract from @kubik-dev/sdk/byok on every surface", () => {
    expect(CLOUD_PROVIDERS.length).toBeGreaterThan(0);
    expect(PROVIDER_BYOK_SPECS.map((spec) => spec.providerId).sort()).toEqual(
      CLOUD_PROVIDERS.map((provider) => provider.id).sort(),
    );
    const corsHeaders = BYOK_CORS_ALLOW_HEADERS.split(", ");

    for (const { id } of CLOUD_PROVIDERS) {
      const fields = getProviderByokSpec(id)?.fields ?? [];
      const creds = Object.fromEntries(
        fields.map((field) => [field.key, `${field.key}-value`]),
      );
      const headers = buildByokHeaders(creds);
      expect(Object.keys(headers), `${id} headers`).toEqual(
        getProviderByokHeaderNames(id),
      );
      for (const header of Object.keys(headers)) {
        expect(header, `${id} header convention`).toMatch(
          new RegExp(`^X-Kubik-${id}-`, "i"),
        );
        expect(corsHeaders, `${id} CORS`).toContain(header);
      }
      expect(
        extractByokHeaders((name) => headers[name]),
        `${id} header round trip`,
      ).toEqual({
        credentials: creds,
        configuredProviders: [id],
        hasAnyHeader: true,
      });
      const env = Object.fromEntries(
        fields.map((field) => [field.remoteEnv, `${field.key}-value`]),
      );
      expect(extractByokFromEnv(env, "remote"), `${id} env`).toEqual({
        credentials: creds,
        configuredProviders: [id],
      });
      expect(
        collectByokSecretValues(creds).length,
        `${id} must flag a secret field`,
      ).toBeGreaterThan(0);
    }

    const surfaces: ReadonlyArray<readonly [string, readonly string[]]> = [
      ["packages/sdk/src/sessions.ts", ["buildByokHeaders"]],
      ["packages/sdk/src/runs.ts", ["buildByokHeaders"]],
      ["convex/http.ts", ["BYOK_CORS_ALLOW_HEADERS", "extractByokHeaders"]],
      [
        "convex/validators.ts",
        ["normalizeByokCredentials", "validateByokCredentials"],
      ],
      ["convex/byok.ts", ["resolveRequestByok"]],
      ["convex/providers/sentry.ts", ["collectByokSecretValues"]],
      ["packages/mcp/src/http.ts", ["extractByokHeaders"]],
      ["packages/mcp/src/config.ts", ["extractByokFromEnv"]],
      ["packages/cli/src/config.ts", ["extractByokFromEnv"]],
      [
        "workers/mcp/src/handler.ts",
        ["BYOK_CORS_ALLOW_HEADERS", "extractByokHeaders"],
      ],
      ["scripts/generate-agent-docs.ts", ["getProviderByokHeaderNames"]],
      ["src/lib/byok.ts", ["PROVIDER_BYOK_SPECS"]],
      ["src/lib/sentry.ts", ["collectByokSecretValues"]],
    ];
    for (const [relPath, bindings] of surfaces) {
      const source = readRepoFile(relPath);
      expect(source, `${relPath} must import the shared BYOK module`).toMatch(
        /from "(?:@kubik-dev\/sdk\/byok|\.\/byok\.js|\.\.\/packages\/sdk\/src\/byok\.ts)"/,
      );
      for (const binding of bindings) {
        expect(source, `${relPath} must use ${binding}`).toContain(binding);
      }
      // A quoted header name means a second, hand-kept copy of the table.
      expect(source, `${relPath} must not spell out BYOK headers`).not.toMatch(
        /["'`]x-kubik-[a-z-]+["'`]/i,
      );
    }
  });

  it("never accepts Docker daemon headers over HTTP", () => {
    for (const file of [
      "packages/sdk/src/byok.ts",
      "convex/http.ts",
      "packages/mcp/src/http.ts",
      "workers/mcp/src/handler.ts",
    ]) {
      expect(readRepoFile(file), file).not.toMatch(/x-kubik-docker/i);
    }
    expect(byokHeaderNames().join(",")).not.toMatch(/x-kubik-docker/i);
  });

  it("routes every redaction surface through @kubik-dev/sdk/redaction with zero hand-copied patterns", () => {
    const sharedModule = "packages/sdk/src/redaction.ts";
    const thinCallers = [
      "convex/http.ts",
      "convex/providers/sentry.ts",
      "src/lib/sentry.ts",
      "packages/sdk/src/providers/adapter.ts",
      "packages/sdk/src/providers/streamRedactor.ts",
      "packages/mcp/src/redact.ts",
      "packages/cli/src/redact.ts",
    ];
    const sharedModuleSources = new Set([
      "@kubik-dev/sdk/redaction",
      "../redaction.js",
    ]);
    const sharedExports = new Set([
      "createStreamRedactor",
      "DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES",
      "isSensitiveKey",
      "redactDeep",
      "redactSensitiveText",
      "redactStreamText",
      "stripAnsiSequences",
      "StreamRedactor",
      "StreamRedactorOptions",
    ]);
    const handCopiedPatternName =
      /^(?:KEY_PREFIX|SENSITIVE_FIELD|SENSITIVE_PARAM|SENSITIVE_KEY|PREVIEW_TOKEN_HEADER|PREVIEW_TOKEN_PARAM|PREVIEW_HOST|VERCEL_CREDENTIAL_HEADER|SPRITES_CREDENTIAL_HEADER|BEARER|FLY_TOKEN)_PATTERN$/;
    /**
     * One marker per rule family, each pinning a fragment only that rule uses.
     * `Bearer\s+` alone is not a marker because it is also the request auth
     * parser in convex/http.ts.
     */
    const handCopiedPatternSources = [
      /kbk\|dtn\|bl\|ibk\|bxd/,
      /Bearer\\s\+\[A-Za-z0-9\._~\+\/=-\]/,
      /FlyV1\\s\+/,
      /x-\[a-z0-9-\]\*-preview-token/,
      /x-api-key\|api\[-_\]\?key/,
      /set-cookie\|cookie\)\\s\*/,
      /bl_preview_token\|_modal_connect_token\|_token/,
      /daytonaproxy\\d\+\\\.net/,
      /"\(\?:spritesToken\|/,
      /\|ownerSecret\)=/,
      /--user\(\?:\\s\+\|=\)/,
      /\[\^\/\\s:@'"\]\+:\)\(\[\^@\\s\/'"\]\+\)\(@\)/,
    ];
    const isHandCopied = (source: string): boolean =>
      handCopiedPatternSources.some((marker) => marker.test(source));
    // The detector is proven against the literal sources the seven callers
    // used to carry, so it can never pass by matching nothing.
    for (const retired of [
      "(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\\b)[A-Za-z0-9._-]{3,})",
      "Bearer\\s+[A-Za-z0-9._~+/=-]{4,}",
      "FlyV1\\s+\\S+",
      "((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id)\\s*[:=]\\s*)([^\\s,;\"'}]+)",
      "((?:x-api-key|api[-_]?key|x-auth-token)\\s*:\\s*)([^\\s]+)",
      "((?:set-cookie|cookie)\\s*:\\s*)([^'\"\\r\\n}]+)",
      "((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\\s\"']+)",
      "(\\b\\d+-)[A-Za-z0-9_-]{8,}(\\.(?:daytonaproxy\\d+\\.net)\\b)",
      '("(?:spritesToken|daytonaApiKey|apiKey)"\\s*:\\s*")((?:\\\\.|[^"\\\\])*)(")',
      "((?:api[-_]?key|token|secret|authorization|ownerSecret)=)([^&\\s\"']+)",
      "((?:-u(?:\\s+|=)?|--user(?:\\s+|=))['\"]?[A-Za-z0-9._][^:\\s'\"]*:)([^\\s'\"]+)",
      "(https?:\\/\\/[^/\\s:@'\"]+:)([^@\\s/'\"]+)(@)",
    ]) {
      expect(isHandCopied(retired), `detector must flag ${retired}`).toBe(true);
    }
    // The key-prefix alternation only exists once the tables are joined at
    // runtime, so no source file may spell it out in a regex or a string.
    const keyPrefixAlternation = "kbk|dtn|bl|ibk|bxd";

    for (const relPath of thinCallers) {
      const sourceFile = ts.createSourceFile(
        relPath,
        readRepoFile(relPath),
        ts.ScriptTarget.Latest,
        true,
        relPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
      const sharedBindings: string[] = [];
      const regexSources: string[] = [];
      const declaredNames: string[] = [];
      const collectNamed = (names: ts.NamedImports | ts.NamedExports) => {
        for (const element of names.elements) {
          sharedBindings.push(element.name.text);
        }
      };
      const visit = (node: ts.Node) => {
        if (
          ts.isImportDeclaration(node) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          sharedModuleSources.has(node.moduleSpecifier.text)
        ) {
          const bindings = node.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            collectNamed(bindings);
          }
        }
        if (
          ts.isExportDeclaration(node) &&
          node.moduleSpecifier !== undefined &&
          ts.isStringLiteral(node.moduleSpecifier) &&
          sharedModuleSources.has(node.moduleSpecifier.text)
        ) {
          const clause = node.exportClause;
          if (clause && ts.isNamedExports(clause)) {
            collectNamed(clause);
          }
        }
        if (ts.isRegularExpressionLiteral(node)) {
          regexSources.push(node.text);
        }
        if (
          ts.isNewExpression(node) &&
          node.expression.getText(sourceFile) === "RegExp" &&
          node.arguments?.[0] &&
          ts.isStringLiteral(node.arguments[0])
        ) {
          regexSources.push(node.arguments[0].text.replace(/\\\\/g, "\\"));
        }
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
          declaredNames.push(node.name.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);

      expect(
        sharedBindings.length,
        `${relPath} must import named redaction bindings from @kubik-dev/sdk/redaction`,
      ).toBeGreaterThan(0);
      for (const binding of sharedBindings) {
        expect(
          sharedExports.has(binding),
          `${relPath} imports unknown redaction binding ${binding}`,
        ).toBe(true);
      }
      expect(
        declaredNames.filter((name) => handCopiedPatternName.test(name)),
        `${relPath} must not declare a local copy of a shared redaction pattern`,
      ).toEqual([]);
      expect(
        regexSources.filter(isHandCopied),
        `${relPath} must not inline a shared redaction regex`,
      ).toEqual([]);
    }

    const runtimeSources = [
      ...collectSourceFiles("src"),
      ...collectSourceFiles("convex"),
      ...collectSourceFiles("packages/sdk/src"),
      ...collectSourceFiles("packages/mcp/src"),
      ...collectSourceFiles("packages/cli/src"),
      ...collectSourceFiles("workers/api-proxy/src"),
      ...collectSourceFiles("workers/mcp/src"),
    ];
    const toPosix = (relPath: string): string =>
      relPath.split(path.sep).join("/");
    expect(runtimeSources.map(toPosix)).toContain(sharedModule);
    for (const relPath of runtimeSources) {
      expect(
        readRepoFile(relPath),
        `${toPosix(relPath)} must not hand-copy the key-prefix alternation`,
      ).not.toContain(keyPrefixAlternation);
    }
    for (const prefix of [
      '"kbk"',
      '"dtn"',
      '"bl"',
      '"ibk"',
      '"bxd"',
      '"lx"',
      '"tk"',
      '"ak"',
      '"as"',
      '"vcp"',
      '"vci"',
      '"vca"',
      '"vcr"',
      '"vck"',
      '"fm2"',
    ]) {
      expect(
        readRepoFile(sharedModule),
        `${sharedModule} lists ${prefix}`,
      ).toContain(prefix);
    }

    const sdkPackage = JSON.parse(
      readRepoFile("packages/sdk/package.json"),
    ) as { exports: Record<string, { types?: string; default?: string }> };
    expect(sdkPackage.exports["./redaction"]).toEqual({
      types: "./dist/redaction.d.ts",
      default: "./dist/redaction.js",
    });
  });

  it("redacts every cloud Provider's keys, headers and fields through the shared module", () => {
    const providerKeys: Record<string, readonly string[]> = {
      daytona: ["dtn_abc123def456"],
      blaxel: ["bl_workspace_abcdef123456"],
      instabox: ["ibk_9b8c7d6e5f4a"],
      boxd: ["bxd_1122334455aabb"],
      luxor: ["lx_abcdefghij0123456789"],
      modal: ["ak-0123456789abcdef", "as-fedcba9876543210"],
      vercel: [
        "vcp_abcdefghij0123456789",
        "vci_abcdefghij0123456789",
        "vca_0123456789abcdefghij",
        "vcr_0123456789abcdefghij",
        "vck_0123456789abcdefghij",
      ],
      sprites: [`fm2_${"A".repeat(20)}`],
      archil: ["key-AbCd1234EfGh5678IjKl9012MnOp"],
      boat: ["boat_AbCd1234EfGh5678IjKl9012MnOp3456QrStUvWx"],
      smolmachines: [`smk_${"Az09_-".repeat(5)}ab`],
    };
    const credentialHeaders: Record<string, readonly string[]> = {
      modal: ["x-kubik-modal-token-id", "x-kubik-modal-token-secret"],
      vercel: [
        "x-kubik-vercel-token",
        "x-kubik-vercel-team-id",
        "x-kubik-vercel-project-id",
      ],
      sprites: ["x-kubik-sprites-key"],
      archil: ["x-kubik-archil-key"],
      boat: ["x-kubik-boat-key"],
      smolmachines: ["x-kubik-smolmachines-key"],
    };

    for (const { id } of CLOUD_PROVIDERS) {
      const keys = providerKeys[id];
      expect(keys, `missing key fixture for Provider ${id}`).toBeDefined();
      for (const key of keys ?? []) {
        const scrubbed = redactSensitiveText(
          `Provider ${id} rejected ${key} today`,
        );
        expect(scrubbed, `${id} key ${key}`).not.toContain(key);
        expect(scrubbed, `${id} key ${key}`).toContain("[REDACTED]");
      }
      for (const { key: field } of getProviderByokSpec(id)?.fields ?? []) {
        expect(
          redactSensitiveText(`{"${field}":"plain-${id}-value-123456"}`),
          `${id} field ${field}`,
        ).toBe(`{"${field}":"[REDACTED]"}`);
        expect(
          redactDeep({ [field]: `plain-${id}-value`, safe: "visible" }),
          `${id} deep field ${field}`,
        ).toEqual({ [field]: "[REDACTED]", safe: "visible" });
      }
      for (const header of credentialHeaders[id] ?? []) {
        expect(
          redactSensitiveText(`${header}: plain-${id}-header`),
          `${id} header ${header}`,
        ).toBe(`${header}: [REDACTED]`);
      }
      expect(
        redactSensitiveText(`x-${id}-preview-token: header-secret-${id}`),
      ).toBe(`x-${id}-preview-token: [REDACTED]`);
      expect(
        redactSensitiveText(
          `https://8787-${id}previewlabel.daytonaproxy01.net/?_token=tok_${id}_123456`,
        ),
        `${id} preview host`,
      ).toBe("https://8787-[REDACTED].daytonaproxy01.net/?_token=[REDACTED]");
    }

    // `boat_` and `box_` also prefix ordinary identifiers, so only a
    // credential-length body is scrubbed.
    expect(
      redactSensitiveText("boat_registration_number box_office_total"),
    ).toBe("boat_registration_number box_office_total");

    const previewAndSchemes = [
      "https://p8080-demo-preview-token.apps.smolmachines.com/",
      "https://p.example/app?bl_preview_token=preview_secret_1&x=1",
      "x-blaxel-preview-token: header_secret_3",
      "Authorization: Bearer abc.def.ghi-123",
      "short Bearer ab",
      "FlyV1 opaque-macaroon",
      "x-kubik-sprites-key=plain-query",
      "x-archil-token: opaque-archil-port-token-02",
      "https://8787-instaboxsecretvalue.instabox.tech/x",
      "-u alice:opaque-basic-05",
      "https://carol:opaque-url-07@api.example.com:8443/v1/items",
      "curl -H 'x-api-key: opaque-header-secret-01'",
      "-H 'Cookie: sid=session_opaque_10; theme=secret_cookie_14'",
      '{"x-api-key":"opaque-json-key-12","set-cookie":"json_set_cookie_16"}',
    ].join(" ");
    const scrubbedPreview = redactSensitiveText(previewAndSchemes);
    for (const secret of [
      "preview_secret_1",
      "header_secret_3",
      "abc.def.ghi-123",
      "Bearer ab",
      "opaque-macaroon",
      "plain-query",
      "opaque-archil-port-token-02",
      "instaboxsecretvalue",
      "opaque-basic-05",
      "opaque-url-07",
      "opaque-header-secret-01",
      "session_opaque_10",
      "secret_cookie_14",
      "opaque-json-key-12",
      "json_set_cookie_16",
    ]) {
      expect(scrubbedPreview).not.toContain(secret);
    }
    expect(scrubbedPreview).toContain("bl_preview_token=[REDACTED]");
    expect(scrubbedPreview).toContain("Bearer [REDACTED]");
    expect(scrubbedPreview).toContain("FlyV1 [REDACTED]");
    expect(scrubbedPreview).toContain(
      "https://carol:[REDACTED]@api.example.com:8443",
    );

    // Sentry scrubs any property whose name merely looks secret-bearing, while
    // API output keeps flags and name lists such as `isByok` readable.
    for (const key of [
      "password",
      "cookie",
      "sprites-key",
      "sprites-token",
      "credentials",
      "byok",
    ]) {
      expect(isSensitiveKey(key), `isSensitiveKey(${key})`).toBe(true);
    }
    expect(isSensitiveKey("providerId")).toBe(false);
    expect(redactDeep({ isByok: true, secretNames: ["DB_PASSWORD"] })).toEqual({
      isByok: true,
      secretNames: ["DB_PASSWORD"],
    });

    const worker = readRepoFile("workers/mcp/src/handler.ts");
    expect(worker).toMatch(
      /import\s*\{[^}]*\bredactSensitiveText\b[^}]*\}\s*from\s*"@kubik-dev\/mcp\/server"/,
    );
    expect(worker).toContain("redactSensitiveText(");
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
        expect(BYOK_CORS_ALLOW_HEADERS.split(", ")).toContain(header);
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
      // Archil is a two-header Provider: a key is bound to the region it was
      // created in, so the region header is required beside the key header.
      expect(CLOUD_PROVIDERS.map((provider) => provider.id)).toContain(
        "archil",
      );
      expect(providerByokHeaderNames("archil")).toEqual([
        "X-Kubik-Archil-Key",
        "X-Kubik-Archil-Region",
      ]);
      expect(
        JSON.stringify(doc.components.schemas.ProviderId),
        "ProviderId enum must list archil",
      ).toContain('"archil"');
      expect(
        getProviderByokSpec("archil"),
        "archil must reject a partial key and region pair",
      ).toMatchObject({ rejectPartial: true });
      expect(CLOUD_PROVIDERS.map((provider) => provider.id)).toContain(
        "smolmachines",
      );
      expect(providerByokHeaderNames("smolmachines")).toEqual([
        "X-Kubik-Smolmachines-Key",
      ]);
      expect(
        JSON.stringify(doc.components.schemas.ProviderId),
        "ProviderId enum must list smolmachines",
      ).toContain('"smolmachines"');
      // ByokDrawer.handleClear must reset every BYOK field state.
      const drawerSource = readRepoFile("src/components/ByokDrawer.tsx");
      const clearBlock =
        /function handleClear\(\)\s*\{([\s\S]*?)\n {2}\}/.exec(
          drawerSource,
        )?.[1] ?? "";
      expect(clearBlock.length).toBeGreaterThan(0);
      for (const spec of PROVIDER_BYOK_SPECS) {
        for (const field of spec.fields) {
          const setter = `set${field.key[0].toUpperCase()}${field.key.slice(1)}("")`;
          expect(
            clearBlock,
            `ByokDrawer handleClear must reset ${field.key}`,
          ).toContain(setter);
        }
      }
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

  // The last `scrollbar-gutter` value declared in top-level `html { }` rules, ignoring comments.
  const effectiveHtmlScrollbarGutter = (css: string): string | undefined => {
    const htmlRuleBodies = Array.from(
      css
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .matchAll(/(?:^|(?<=[{};]))\s*html\s*\{([^}]*)\}/gm),
      (match) => match[1],
    );
    const gutterValues = htmlRuleBodies.flatMap((body) =>
      Array.from(
        body.matchAll(/(?:^|;)\s*scrollbar-gutter\s*:\s*([^;]+?)\s*(?=;|$)/g),
        (match) => match[1],
      ),
    );
    return gutterValues[gutterValues.length - 1];
  };

  it("keeps scrollbar-gutter: stable on html in src/index.css", () => {
    expect(
      effectiveHtmlScrollbarGutter(readRepoFile("src/index.css")),
      "src/index.css html rule must declare scrollbar-gutter: stable",
    ).toBe("stable");
  });

  it("sees a later same-line html block that overrides scrollbar-gutter", () => {
    expect(
      effectiveHtmlScrollbarGutter(
        "html { scrollbar-gutter: stable } html { scrollbar-gutter: auto }",
      ),
    ).toBe("auto");
    expect(
      effectiveHtmlScrollbarGutter(
        "html { scrollbar-gutter: stable; scrollbar-gutter: auto }",
      ),
    ).toBe("auto");
    expect(
      effectiveHtmlScrollbarGutter(
        "html {\n  scrollbar-gutter: stable;\n  scrollbar-gutter: auto;\n}",
      ),
    ).toBe("auto");
    expect(
      effectiveHtmlScrollbarGutter(
        "html { /* scrollbar-gutter: stable; */ color: red }",
      ),
    ).toBeUndefined();
  });

  it("never combines core-terminal with a Tailwind overflow utility", () => {
    // .core-terminal is unlayered and sets overflow: hidden, so a layered
    // Tailwind overflow-* utility on the same element can never win
    // (DESIGN.md, "CSS precedence"). Scrollable terminals use the
    // data-scroll variant on .core-terminal instead.
    const overflowUtility =
      /(?:^|[\s"'`])overflow-(?:x-|y-)?(?:auto|hidden|scroll|visible|clip)\b/;
    for (const relPath of collectSourceFiles("src")) {
      const source = readRepoFile(relPath);
      const stringLiterals =
        source.match(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) ?? [];
      for (const literal of stringLiterals) {
        if (!literal.includes("core-terminal")) continue;
        expect(
          overflowUtility.test(literal),
          `${relPath} combines core-terminal with a Tailwind overflow utility; use the core-terminal data-scroll variant instead`,
        ).toBe(false);
      }
    }
  });

  it("keeps HarborScene wired to the tested canvas resize helpers", () => {
    const source = readRepoFile("src/components/HarborScene.tsx");
    expect(source).toContain("updateCanvasBackingStore(");
    expect(source).toMatch(
      /new ResizeObserver\(\s*createCanvasResizeHandler\(/,
    );
    expect(
      source,
      "HarborScene must size its canvas through updateCanvasBackingStore",
    ).not.toMatch(/canvas\.(?:width|height)\s*=(?!=)/);
  });
});
