// @vitest-environment node
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NotFoundPage } from "../components/NotFoundPage";
import { parsePathToView, viewToPath, type AppView } from "./navigation";

describe("navigation & NotFoundPage", () => {
  it("parses canonical routes and returns not-found for unknown paths", () => {
    expect(parsePathToView("/")).toBe("landing");
    expect(parsePathToView("")).toBe("landing");
    expect(parsePathToView("///")).toBe("landing");

    expect(parsePathToView("/console")).toBe("console");
    expect(parsePathToView("/console/")).toBe("console");
    expect(parsePathToView("/CONSOLE")).toBe("console");
    expect(parsePathToView("/race")).toBe("race");
    expect(parsePathToView("/routing")).toBe("routing");

    expect(parsePathToView("/docs")).toBe("docs");
    expect(parsePathToView("/docs/")).toBe("docs");
    expect(parsePathToView("/docs/mcp")).toBe("docs");
    expect(parsePathToView("/Docs/mcp")).toBe("docs");
    expect(parsePathToView("/docs/does-not-exist")).toBe("docs");
    expect(parsePathToView("/DOCS/does-not-exist")).toBe("docs");

    for (const unknown of [
      "/unknown",
      "/console/extra",
      "/console-typo",
      "/race/123",
      "/routing/keys",
      "/mcp",
    ]) {
      expect(parsePathToView(unknown), unknown).toBe("not-found");
    }
  });

  it("maps every navigable AppView to its canonical path", () => {
    const expected: Record<AppView, string> = {
      landing: "/",
      console: "/console",
      race: "/race",
      routing: "/routing",
      docs: "/docs",
    };
    for (const [view, path] of Object.entries(expected)) {
      expect(viewToPath(view as AppView)).toBe(path);
    }
  });

  it("renders accessible Core Print-Lab NotFoundPage recovery links without UI hygiene violations", () => {
    const markup = renderToStaticMarkup(
      createElement(NotFoundPage, {
        pathname: "/missing/route",
        onNavigate: () => {},
      }),
    );

    expect(markup).toContain('id="main-content"');
    expect(markup).toContain("404 / Route not found");
    expect(markup).toContain("Page not found");
    expect(markup).toContain("Unmatched route");
    expect(markup).toContain("Available pages");
    expect(markup).toContain("path: /missing/route");
    expect(markup).toContain("not_found: no matching page for this path");
    expect(markup).toContain("/missing/route");
    expect(markup).toContain('href="/"');
    expect(markup).toContain('href="/console"');
    expect(markup).toContain('href="/race"');
    expect(markup).toContain('href="/routing"');
    expect(markup).toContain('href="/docs"');
    expect(markup).not.toContain("HTTP 404");
    expect(markup).not.toContain("kubik.my.id");
    expect(markup).not.toContain("Kubik view");
    expect(markup).not.toContain("\u2014");
    expect(markup).not.toContain("transition-all");
  });
});
