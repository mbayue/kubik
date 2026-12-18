import { getApiDocPage } from "./docs/api";
import { getMcpDocPage } from "./docs/mcp";
import { getProvidersDocPage } from "./docs/providers";
import { getQuickstartDocPage } from "./docs/quickstart";
import { getRoutingDocPage } from "./docs/routing";
import { getSdkDocPage } from "./docs/sdk";
import { getSecurityDocPage } from "./docs/security";
import { getSessionsDocPage } from "./docs/sessions";
import {
  DOC_GROUPS,
  type DocActionTarget,
  type DocBlock,
  type DocCodeBlockData,
  type DocCodeTab,
  type DocEndpointItem,
  type DocGroup,
  type DocPage,
  type DocSearchMatch,
  type DocSection,
} from "./docs/types";

export {
  DOC_GROUPS,
  type DocActionTarget,
  type DocBlock,
  type DocCodeBlockData,
  type DocCodeTab,
  type DocEndpointItem,
  type DocGroup,
  type DocPage,
  type DocSearchMatch,
  type DocSection,
};

function blockSearchText(block: DocBlock): string {
  switch (block.kind) {
    case "paragraph":
      return block.text;
    case "bullets":
      return block.items
        .map((item) => `${item.label ?? ""} ${item.text}`)
        .join(" ");
    case "callout":
      return `${block.title} ${block.text}`;
    case "code": {
      const codeBody = block.tabs
        ? block.tabs.map((tab) => `${tab.label} ${tab.code}`).join(" ")
        : block.code;
      return `${block.title} ${codeBody}`;
    }
    case "table":
      return `${block.caption} ${block.columns.join(" ")} ${block.rows
        .flat()
        .join(" ")}`;
    case "endpoints":
      return block.items
        .map(
          (item) =>
            `${item.method} ${item.path} ${item.scope} ${item.summary} ${item.notes ?? ""}`,
        )
        .join(" ");
    case "actions":
      return block.items.map((item) => item.label).join(" ");
  }
}

/** Filter documentation guides and section anchors against a plain-text search query. */
export function filterDocsIndex(
  pages: ReadonlyArray<DocPage>,
  rawQuery: string,
): DocSearchMatch[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return pages.map((page) => ({ page, matchingSections: [] }));
  }

  const results: DocSearchMatch[] = [];
  for (const page of pages) {
    const pageMetaMatches =
      page.title.toLowerCase().includes(query) ||
      page.summary.toLowerCase().includes(query) ||
      page.kicker.toLowerCase().includes(query) ||
      page.group.toLowerCase().includes(query);

    const matchingSections: Array<{ id: string; title: string }> = [];
    for (const section of page.sections) {
      const sectionText =
        `${section.title} ${section.blocks.map(blockSearchText).join(" ")}`.toLowerCase();
      if (sectionText.includes(query)) {
        matchingSections.push({ id: section.id, title: section.title });
      }
    }

    if (pageMetaMatches || matchingSections.length > 0) {
      results.push({ page, matchingSections });
    }
  }
  return results;
}

/** Return the full suite of 8 Core Print-Lab developer guides with live base URL examples. */
export function getDocsPages(httpBaseUrl: string): DocPage[] {
  const base = httpBaseUrl.replace(/\/+$/, "");

  return [
    getQuickstartDocPage(base),
    getRoutingDocPage(),
    getProvidersDocPage(),
    getSessionsDocPage(base),
    getApiDocPage(base),
    getSdkDocPage(base),
    getMcpDocPage(),
    getSecurityDocPage(),
  ];
}
