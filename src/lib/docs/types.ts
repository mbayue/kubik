import type { DocSlug } from "@/lib/docsRoutes";

export type DocGroup = "Getting started" | "Core platform" | "Operations";

export type DocActionTarget =
  | { type: "view"; view: "console" | "race" | "routing" }
  | { type: "doc"; slug: DocSlug }
  | { type: "byok" };

export interface DocEndpointItem {
  method: "GET" | "POST" | "PUT";
  path: string;
  scope: string;
  summary: string;
  notes?: string;
}

export interface DocCodeTab {
  label: string;
  code: string;
}

export type DocCodeBlockData =
  | {
      kind: "code";
      title: string;
      code: string;
      tabs?: never;
    }
  | {
      kind: "code";
      title: string;
      tabs: ReadonlyArray<DocCodeTab>;
      code?: never;
    };

export type DocBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "bullets"; items: Array<{ label?: string; text: string }> }
  | { kind: "callout"; tone: "note" | "warning"; title: string; text: string }
  | DocCodeBlockData
  | { kind: "table"; caption: string; columns: string[]; rows: string[][] }
  | { kind: "endpoints"; items: DocEndpointItem[] }
  | {
      kind: "actions";
      items: Array<{ label: string; target: DocActionTarget }>;
    };

export interface DocSection {
  id: string;
  title: string;
  blocks: DocBlock[];
}

export interface DocPage {
  slug: DocSlug;
  chapter: string;
  kicker: string;
  title: string;
  group: DocGroup;
  summary: string;
  sections: DocSection[];
}

export interface DocSearchMatch {
  page: DocPage;
  matchingSections: Array<{ id: string; title: string }>;
}

export const DOC_GROUPS: ReadonlyArray<DocGroup> = [
  "Getting started",
  "Core platform",
  "Operations",
];
