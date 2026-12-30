import { getProviderByokSpec } from "@kubik-dev/sdk/byok";
import { PROVIDER_CATALOG } from "@kubik-dev/sdk/providers/catalog";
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
    expect(parseDocPath("/DOCS/")).toEqual({
      slug: "quickstart",
      notFoundSlug: null,
    });
    expect(parseDocPath("/Docs/mcp")).toEqual({
      slug: "mcp",
      notFoundSlug: null,
    });
    expect(parseDocPath("/DOCS/does-not-exist")).toEqual({
      slug: "quickstart",
      notFoundSlug: "does-not-exist",
    });
    expect(parseDocPath("/docs?x=1")).toEqual({
      slug: "quickstart",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/mcp#top")).toEqual({
      slug: "mcp",
      notFoundSlug: null,
    });
    expect(parseDocPath("/docs/unknown?x=1")).toEqual({
      slug: "quickstart",
      notFoundSlug: "unknown",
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
  });

  it("documents env vars and BYOK headers for every catalog Provider", () => {
    const pages = getDocsPages("https://demo.convex.site");
    for (const slug of ["quickstart", "sdk", "mcp"]) {
      const page = pages.find((entry) => entry.slug === slug);
      const table = page?.sections
        .flatMap(({ blocks }) => blocks)
        .find(
          (block) =>
            block.kind === "table" &&
            block.caption === "Provider keys and BYOK headers",
        );
      if (table?.kind !== "table")
        throw new Error("Missing Provider table in " + slug);

      expect(table.rows).toHaveLength(PROVIDER_CATALOG.length);
      for (const { id, name } of PROVIDER_CATALOG) {
        const row = table.rows.find(([provider]) => provider === name);
        expect(row, slug + ": " + name).toBeDefined();
        if (id === "docker") {
          expect(row?.[1]).toContain("KUBIK_DOCKER_ENABLED");
          expect(row?.[2]).toBe("None");
          continue;
        }
        const spec = getProviderByokSpec(id);
        if (!spec) throw new Error("Missing BYOK spec for " + id);
        for (const field of spec.fields) {
          expect(row?.[1]).toContain(field.standaloneEnv);
          expect(row?.[2]).toContain(field.header);
        }
      }
    }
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
    expect(mcpNpxMatches.some((entry) => entry.page.slug === "mcp")).toBe(true);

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

  it("lists the shared boat.dev deployment key and optional BYOK header", () => {
    const quickstart = getDocsPages("https://demo.convex.site").find(
      (page) => page.slug === "quickstart",
    );
    expect(JSON.stringify(quickstart)).toContain(
      '["boat.dev","BOAT_API_KEY","X-Kubik-Boat-Key",',
    );
  });

  it("documents Smol Machines setup, pricing, limits, and BYOK headers across guides", () => {
    const pages = getDocsPages("https://demo.convex.site");
    const bySlug = new Map(pages.map((page) => [page.slug, page]));

    const providersText = JSON.stringify(bySlug.get("providers"));
    expect(providersText).toContain("smolmachines");
    expect(providersText).toContain("SMOL_CLOUD_TOKEN");
    expect(providersText).toContain("X-Kubik-Smolmachines-Key");
    expect(providersText).toContain("$0.07/hr");
    expect(providersText).toContain("$0.14/hr");
    expect(providersText).toContain("$0.28/hr");
    expect(providersText).toContain("$0.56/hr");
    expect(providersText).toContain("active-cpu");
    expect(providersText).toContain("providerRenewed: false");
    expect(providersText).toContain("25 MiB");
    expect(providersText).toContain("64 MiB");
    expect(providersText).toContain("preview_unsupported");
    expect(providersText).toContain("session_expired");
    expect(providersText).toContain("US regions");

    for (const slug of [
      "providers",
      "quickstart",
      "sdk",
      "mcp",
      "security",
    ] as const) {
      const text = JSON.stringify(bySlug.get(slug));
      expect(text, `${slug} must document SMOL_CLOUD_TOKEN`).toContain(
        "SMOL_CLOUD_TOKEN",
      );
      expect(text, `${slug} must document X-Kubik-Smolmachines-Key`).toContain(
        "X-Kubik-Smolmachines-Key",
      );
    }

    expect(JSON.stringify(bySlug.get("routing"))).toContain("smolmachines");
    expect(JSON.stringify(bySlug.get("sessions"))).toContain("Smol Machines");
    expect(JSON.stringify(bySlug.get("api"))).toContain("Smol Machines");

    const smolMatches = filterDocsIndex(pages, "X-Kubik-Smolmachines-Key");
    expect(smolMatches.map((entry) => entry.page.slug)).toEqual(
      expect.arrayContaining([
        "quickstart",
        "providers",
        "sdk",
        "mcp",
        "security",
      ]),
    );
  });
});
