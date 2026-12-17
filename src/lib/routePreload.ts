import type { AppView } from "@/lib/navigation";

let missionControlPromise: Promise<typeof import("@/components/MissionControl")> | null =
  null;
let racePlaygroundPromise: Promise<typeof import("@/components/RacePlayground")> | null =
  null;
let routingSdkPromise: Promise<typeof import("@/components/RoutingSdkView")> | null =
  null;
let docsPagePromise: Promise<typeof import("@/components/DocsPage")> | null =
  null;
let byokDrawerPromise: Promise<typeof import("@/components/ByokDrawer")> | null =
  null;

/** Lazy loader for Mission Control keeping the default bundle lean. */
export function loadMissionControl() {
  if (!missionControlPromise) {
    missionControlPromise = import("@/components/MissionControl");
  }
  return missionControlPromise;
}

/** Lazy loader for Race Playground. */
export function loadRacePlayground() {
  if (!racePlaygroundPromise) {
    racePlaygroundPromise = import("@/components/RacePlayground");
  }
  return racePlaygroundPromise;
}

/** Lazy loader for Routing & SDK view. */
export function loadRoutingSdkView() {
  if (!routingSdkPromise) {
    routingSdkPromise = import("@/components/RoutingSdkView");
  }
  return routingSdkPromise;
}

/** Lazy loader for Developer Docs (retains dedicated DocsPage-*.js split). */
export function loadDocsPage() {
  if (!docsPagePromise) {
    docsPagePromise = import("@/components/DocsPage");
  }
  return docsPagePromise;
}

/** Lazy loader for the Session BYOK slide-over drawer. */
export function loadByokDrawer() {
  if (!byokDrawerPromise) {
    byokDrawerPromise = import("@/components/ByokDrawer");
  }
  return byokDrawerPromise;
}

/** Idempotently warm a workspace route chunk ahead of navigation. */
export function prefetchView(view: AppView): void {
  switch (view) {
    case "console":
      void loadMissionControl();
      break;
    case "race":
      void loadRacePlayground();
      break;
    case "routing":
      void loadRoutingSdkView();
      break;
    case "docs":
      void loadDocsPage();
      break;
    case "landing":
      break;
  }
}

/** Idempotently warm the BYOK drawer chunk ahead of opening. */
export function prefetchByokDrawer(): void {
  void loadByokDrawer();
}
