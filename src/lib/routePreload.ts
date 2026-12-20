import type { AppView } from "@/lib/navigation";

let missionControlPromise: Promise<
  typeof import("@/components/MissionControl")
> | null = null;
let racePlaygroundPromise: Promise<
  typeof import("@/components/RacePlayground")
> | null = null;
let routingSdkPromise: Promise<
  typeof import("@/components/RoutingSdkView")
> | null = null;
let docsPagePromise: Promise<typeof import("@/components/DocsPage")> | null =
  null;
let notFoundPagePromise: Promise<
  typeof import("@/components/NotFoundPage")
> | null = null;
let byokDrawerPromise: Promise<
  typeof import("@/components/ByokDrawer")
> | null = null;
let landingRunOptionsPromise: Promise<
  typeof import("@/components/LandingRunOptionsPanel")
> | null = null;

/** Lazy loader for Mission Control keeping the default bundle lean. */
export function loadMissionControl() {
  if (!missionControlPromise) {
    missionControlPromise = import("@/components/MissionControl").catch(
      (err) => {
        missionControlPromise = null;
        throw err;
      },
    );
  }
  return missionControlPromise;
}

/** Lazy loader for Race Playground. */
export function loadRacePlayground() {
  if (!racePlaygroundPromise) {
    racePlaygroundPromise = import("@/components/RacePlayground").catch(
      (err) => {
        racePlaygroundPromise = null;
        throw err;
      },
    );
  }
  return racePlaygroundPromise;
}

/** Lazy loader for Routing & SDK view. */
export function loadRoutingSdkView() {
  if (!routingSdkPromise) {
    routingSdkPromise = import("@/components/RoutingSdkView").catch((err) => {
      routingSdkPromise = null;
      throw err;
    });
  }
  return routingSdkPromise;
}

/** Lazy loader for Developer Docs (retains dedicated DocsPage-*.js split). */
export function loadDocsPage() {
  if (!docsPagePromise) {
    docsPagePromise = import("@/components/DocsPage").catch((err) => {
      docsPagePromise = null;
      throw err;
    });
  }
  return docsPagePromise;
}

/** Lazy loader for the dedicated 404 Not Found recovery view. */
export function loadNotFoundPage() {
  if (!notFoundPagePromise) {
    notFoundPagePromise = import("@/components/NotFoundPage").catch((err) => {
      notFoundPagePromise = null;
      throw err;
    });
  }
  return notFoundPagePromise;
}

/** Lazy loader for the Session BYOK slide-over drawer. */
export function loadByokDrawer() {
  if (!byokDrawerPromise) {
    byokDrawerPromise = import("@/components/ByokDrawer").catch((err) => {
      byokDrawerPromise = null;
      throw err;
    });
  }
  return byokDrawerPromise;
}

/** Lazy loader for the collapsible hero run options panel (splits @base-ui/react/select out of entry). */
export function loadLandingRunOptionsPanel() {
  if (!landingRunOptionsPromise) {
    landingRunOptionsPromise =
      import("@/components/LandingRunOptionsPanel").catch((err) => {
        landingRunOptionsPromise = null;
        throw err;
      });
  }
  return landingRunOptionsPromise;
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

/** Idempotently warm the hero run options panel ahead of expanding. */
export function prefetchLandingRunOptionsPanel(): void {
  void loadLandingRunOptionsPanel();
}
