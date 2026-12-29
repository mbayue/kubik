import { normalizeRelPath } from "./repo-paths.ts";

/** Files covered by the repository's em dash guardrail. Single source of truth for scope. */
export function isInEmDashScope(relPath: string): boolean {
  const file = normalizeRelPath(relPath);
  return (
    file.startsWith("src/") ||
    /^workers\/[^/]+\/src\//.test(file) ||
    file.startsWith("packages/mcp/src/") ||
    /^packages\/[^/]+\/CHANGELOG\.md$/.test(file) ||
    /^packages\/[^/]+\/README\.md$/.test(file) ||
    /^packages\/[^/]+\/package\.json$/.test(file) ||
    ["README.md", "CODING_STANDARDS.md", "hackathon.md"].includes(file) ||
    file === "scripts/generate-agent-docs.ts"
  );
}
