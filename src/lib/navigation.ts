export type AppView = "landing" | "console" | "race" | "routing" | "docs";

export interface WorkspaceNavItem {
  view: Exclude<AppView, "landing">;
  href: string;
  label: string;
}

/** Primary workspace routes shared between TopNav and AppFooter. */
export const WORKSPACE_NAV_ITEMS: ReadonlyArray<WorkspaceNavItem> = [
  { view: "console", href: "/console", label: "Mission Control" },
  { view: "race", href: "/race", label: "Race Playground" },
  { view: "routing", href: "/routing", label: "Routing & SDK" },
  { view: "docs", href: "/docs", label: "Docs" },
];

/** Map URL pathname to an application workspace view. */
export function parsePathToView(pathname: string): AppView {
  if (pathname.startsWith("/race")) {
    return "race";
  }
  if (pathname.startsWith("/routing")) {
    return "routing";
  }
  if (pathname.startsWith("/console")) {
    return "console";
  }
  if (pathname === "/docs" || pathname.startsWith("/docs/")) {
    return "docs";
  }
  return "landing";
}

/** Resolve canonical URL path for an application workspace view. */
export function viewToPath(view: AppView): string {
  switch (view) {
    case "landing":
      return "/";
    case "race":
      return "/race";
    case "routing":
      return "/routing";
    case "console":
      return "/console";
    case "docs":
      return "/docs";
  }
}
