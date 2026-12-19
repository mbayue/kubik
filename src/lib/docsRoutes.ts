export type DocSlug =
  | "quickstart"
  | "routing"
  | "providers"
  | "sessions"
  | "api"
  | "sdk"
  | "mcp"
  | "security";

export interface ParsedDocRoute {
  slug: DocSlug;
  notFoundSlug: string | null;
}

export const VALID_DOC_SLUGS: ReadonlySet<DocSlug> = new Set<DocSlug>([
  "quickstart",
  "routing",
  "providers",
  "sessions",
  "api",
  "sdk",
  "mcp",
  "security",
]);

function decodePathSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Parse `/docs` or `/docs/:slug` into a canonical guide slug plus optional unknown fallback notice. */
export function parseDocPath(pathname: string): ParsedDocRoute {
  const pathOnly = (pathname.split(/[?#]/, 1)[0] ?? "").trim();
  const trimmed = pathOnly.replace(/\/+$/, "");
  const lower = trimmed.toLowerCase();
  if (lower === "" || lower === "/docs" || !lower.startsWith("/docs/")) {
    return { slug: "quickstart", notFoundSlug: null };
  }

  const rest = trimmed.slice("/docs/".length);
  const decoded = decodePathSafe(rest);
  const normalized = decoded.toLowerCase() as DocSlug;
  if (!rest.includes("/") && VALID_DOC_SLUGS.has(normalized)) {
    return { slug: normalized, notFoundSlug: null };
  }
  return { slug: "quickstart", notFoundSlug: decoded };
}
