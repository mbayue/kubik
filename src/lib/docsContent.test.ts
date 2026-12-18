import { describe, expect, it } from "vitest";
import { filterDocsIndex, getDocsPages } from "./docsContent";
import { parseDocPath } from "./docsRoutes";

describe("docsContent", () => {
  it("parses /docs routes and reports unknown single and multi-segment slugs", () => {
    expect(parseDocPath("/docs")).toEqual({
      slug: "quickstart",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/")).toEqual({
      slug: "quickstart",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/api")).toEqual({
      slug: "api",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/SESSIONS/")).toEqual({
      slug: "sessions",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/mcp")).toEqual({
      slug: "mcp",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/MCP/")).toEqual({
      slug: "mcp",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/does-not-exist")).toEqual({
      slug: "quickstart",
      notFoundSlug: "does-not-exist",
    });
    expect(parseDocPath("/docs/a/b")).toEqual({
      slug: "quickstart",
      notFoundSlug: "a/b",
    });
    expect(parseDocPath("/docs/foo/bar/")).toEqual({
      slug: "quickstart",
      notFoundSlug: "foo/bar",
    });
  });

  it("provides 8 complete guides with chapters, unique IDs, clean code blocks, and glossary compliance", () => {
    const pages = getDocsPages("https://demo.convex.site/");
    expect(pages).toHaveLength(8);

    const slugSet = new Set(pages.map((page) => page.slug));
    expect(slugSet.size).toBe(8);

    for (const page of pages) {
      expect(page.chapter).toMatch(/^0[1-8]$/);
      expect(page.sections.length).toBeGreaterThan(0);
      expect(page.title).not.toContain("\u2014");
      expect(page.summary).not.toContain("\u2014");

      const sectionIds = new Set<string>();
      for (const section of page.sections) {
        expect(sectionIds.has(section.id)).toBe(false);
        sectionIds.add(section.id);
        expect(section.blocks.length).toBeGreaterThan(0);
        expect(JSON.stringify(section)).not.toContain("\u2014");

        for (const block of section.blocks) {
          if (block.kind === "code" && "tabs" in block && block.tabs) {
            expect("code" in block ? block.code : undefined).toBeUndefined();
          }
        }
      }
    }

    const serializedAll = JSON.stringify(pages);
    expect(serializedAll).toContain("https://demo.convex.site/v1/runs");
    expect(serializedAll).toContain("https://demo.convex.site/v1/sessions");
    expect(serializedAll).not.toContain("https://demo.convex.site//v1");
    expect(serializedAll).not.toMatch(/sandbox backends/i);
    expect(serializedAll).not.toMatch(/background jobs/i);
    expect(serializedAll).not.toMatch(/Selection strategies/i);
    expect(serializedAll).not.toContain("Mode B+");
    expect(serializedAll).not.toContain("Official SaaS");
    expect(serializedAll).not.toContain("compatibility alias");
    expect(serializedAll).not.toContain("bold-caiman-375");
    expect(serializedAll).toContain("KUBIK_BYOK_BL_API_KEY");
  });

  it("filters guides and section headings cleanly", () => {
    const pages = getDocsPages("https://demo.convex.site");

    const all = filterDocsIndex(pages, "");
    expect(all).toHaveLength(8);

    const mcpHostedMatches = filterDocsIndex(pages, "mcp.kubik.my.id");
    expect(mcpHostedMatches.some((entry) => entry.page.slug === "mcp")).toBe(
      true,
    );

    const mcpNpxMatches = filterDocsIndex(pages, "@kubik-dev/mcp");
    expect(mcpNpxMatches.some((entry) => entry.page.slug === "mcp")).toBe(
      true,
    );

    const ttlMatches = filterDocsIndex(pages, "renewTtl");
    expect(ttlMatches.length).toBeGreaterThanOrEqual(1);
    expect(ttlMatches.some((entry) => entry.page.slug === "sessions")).toBe(
      true,
    );

    const endpointMatches = filterDocsIndex(pages, "/v1/races");
    expect(endpointMatches.some((entry) => entry.page.slug === "api")).toBe(
      true,
    );

    const empty = filterDocsIndex(pages, "zxqwv-nonexistent-term-999");
    expect(empty).toEqual([]);
  });
});
