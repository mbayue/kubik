import { LazyMotion, MotionConfig } from "motion/react";
import {
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { AppFooter } from "@/components/AppFooter";
import {
  ByokDrawerSkeleton,
  ConnectionStatusBanner,
  SectionErrorBoundary,
  WorkspacePageSkeleton,
} from "@/components/AsyncStates";
import { LandingPage } from "@/components/LandingPage";
import { TopNav } from "@/components/TopNav";
import {
  clearSessionByok,
  getActiveByokProviders,
  readSessionByok,
  writeSessionByok,
  type SessionByokCredentials,
} from "@/lib/byok";
import { parseDocPath, type DocSlug } from "@/lib/docsRoutes";
import {
  canReturnFocus,
  resolveByokOpener,
  toFocusReturnCandidate,
} from "@/lib/keyboard";
import { parsePathToView, viewToPath, type AppView } from "@/lib/navigation";
import {
  loadByokDrawer,
  loadDocsPage,
  loadMissionControl,
  loadNotFoundPage,
  loadRacePlayground,
  loadRoutingSdkView,
  prefetchByokDrawer,
  prefetchView,
} from "@/lib/routePreload";
import {
  applyTheme,
  COLOR_SCHEME_QUERY,
  getPreferredTheme,
  readStoredTheme,
  type KubikTheme,
} from "@/lib/theme";
import { useDelayedFlag } from "@/lib/useStableQuery";

const MissionControl = lazy(() =>
  loadMissionControl().then((module) => ({
    default: module.MissionControl,
  })),
);
const RacePlayground = lazy(() =>
  loadRacePlayground().then((module) => ({
    default: module.RacePlayground,
  })),
);
const RoutingSdkView = lazy(() =>
  loadRoutingSdkView().then((module) => ({
    default: module.RoutingSdkView,
  })),
);
const DocsPage = lazy(() =>
  loadDocsPage().then((module) => ({
    default: module.DocsPage,
  })),
);
const NotFoundPage = lazy(() =>
  loadNotFoundPage().then((module) => ({
    default: module.NotFoundPage,
  })),
);
const ByokDrawer = lazy(() =>
  loadByokDrawer().then((module) => ({
    default: module.ByokDrawer,
  })),
);

const loadMotionFeatures = () =>
  import("@/lib/motionFeatures").then((module) => module.default);

export default function App() {
  const [theme, setTheme] = useState<KubikTheme>(getPreferredTheme);
  const [hasExplicitTheme, setHasExplicitTheme] = useState(
    () => readStoredTheme() !== null,
  );
  const [pathname, setPathname] = useState<string>(() =>
    typeof window === "undefined" ? "/" : window.location.pathname,
  );
  const [byokCredentials, setByokCredentials] =
    useState<SessionByokCredentials>(() => readSessionByok());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isRoutePending, startRouteTransition] = useTransition();
  const showRouteProgress = useDelayedFlag(isRoutePending, 120);
  // The element that opened the BYOK drawer, captured synchronously at click
  // time: the loading skeleton focuses its own close button and unmounts, so
  // the drawer itself can no longer recover the opener from document.activeElement.
  const byokTriggerRef = useRef<HTMLElement | null>(null);
  const byokWasOpenRef = useRef(false);
  // Safari does not move focus to a button or link on click, so the click's
  // target is remembered in the capture phase as a second opener source.
  const lastActivatedRef = useRef<HTMLElement | null>(null);

  const activeView = useMemo(() => parsePathToView(pathname), [pathname]);
  const parsedDoc = useMemo(() => parseDocPath(pathname), [pathname]);

  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  useEffect(() => {
    function handlePopState() {
      startRouteTransition(() => {
        setPathname(window.location.pathname);
      });
    }
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    if (activeView === "not-found") {
      document.title = "404: Page not found | Kubik";
    } else if (activeView !== "docs") {
      document.title = "Kubik: Sandbox Router and Mission Control";
    }
  }, [activeView]);

  useEffect(() => {
    if (hasExplicitTheme) return;
    const scheme = window.matchMedia(COLOR_SCHEME_QUERY);
    const followScheme = () => {
      const next = scheme.matches ? "dark" : "light";
      if (document.documentElement.dataset.theme !== next)
        applyTheme(next, false);
      setTheme(next);
    };
    followScheme();
    scheme.addEventListener("change", followScheme);
    return () => scheme.removeEventListener("change", followScheme);
  }, [hasExplicitTheme]);

  function handleSelectTheme(next: KubikTheme) {
    setHasExplicitTheme(true);
    applyTheme(next);
    setTheme(next);
  }

  function handleNavigate(view: AppView) {
    prefetchView(view);
    const targetPath = viewToPath(view);
    if (window.location.pathname !== targetPath || window.location.hash) {
      window.history.pushState(null, "", targetPath);
    }
    startRouteTransition(() => {
      setPathname(targetPath);
    });
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function handleSelectDoc(slug: DocSlug, hash?: string) {
    prefetchView("docs");
    const nextPath = `/docs/${slug}`;
    const fullUrl = hash ? `${nextPath}#${hash}` : nextPath;
    if (`${window.location.pathname}${window.location.hash}` !== fullUrl) {
      window.history.pushState(null, "", fullUrl);
    }
    startRouteTransition(() => {
      setPathname(nextPath);
    });
    if (hash) {
      window.requestAnimationFrame(() => {
        document.getElementById(hash)?.scrollIntoView({ behavior: "auto" });
      });
    } else {
      window.scrollTo({ top: 0, behavior: "auto" });
    }
  }

  function handleSaveByok(next: SessionByokCredentials) {
    const saved = writeSessionByok(next);
    setByokCredentials(saved);
    setDrawerOpen(false);
  }

  function handleClearByok() {
    const cleared = clearSessionByok();
    setByokCredentials(cleared);
  }

  function openByokDrawer() {
    const activeElement = document.activeElement;
    byokTriggerRef.current = resolveByokOpener({
      clicked: lastActivatedRef.current,
      activeElement:
        activeElement instanceof HTMLElement && activeElement !== document.body
          ? activeElement
          : null,
    });
    prefetchByokDrawer();
    setDrawerOpen(true);
  }

  // Remember the closest button or link of every click before React handles
  // it, so openers opened from browsers that do not focus on click (Safari)
  // still get focus back, and clear it once the click's handlers have run, so
  // a later programmatic open never reuses an old capture. Keyboard
  // activation also fires a click, so it is covered the same way.
  useEffect(() => {
    function captureActivatedControl(event: MouseEvent) {
      if (!(event.target instanceof Element)) return;
      lastActivatedRef.current = event.target.closest<HTMLElement>("button, a");
    }
    function clearActivatedControl() {
      lastActivatedRef.current = null;
    }
    document.addEventListener("click", captureActivatedControl, true);
    // Bubble phase on the document: React's handlers at the root have run.
    document.addEventListener("click", clearActivatedControl);
    return () => {
      document.removeEventListener("click", captureActivatedControl, true);
      document.removeEventListener("click", clearActivatedControl);
    };
  }, []);

  // Closing the drawer (close button, Escape, backdrop, save, or the loading
  // skeleton) returns focus to the opener, falling back to the first visible
  // header keys trigger (the desktop keys button, else the menu button) when
  // the opener was removed or disabled while the drawer was open.
  useEffect(() => {
    if (drawerOpen) {
      byokWasOpenRef.current = true;
      return;
    }
    if (!byokWasOpenRef.current) return;
    byokWasOpenRef.current = false;
    const trigger = byokTriggerRef.current;
    byokTriggerRef.current = null;
    if (canReturnFocus(toFocusReturnCandidate(trigger))) {
      trigger?.focus();
      return;
    }
    const fallback = Array.from(
      document.querySelectorAll<HTMLElement>("[data-byok-drawer-trigger]"),
    ).find((element) => canReturnFocus(toFocusReturnCandidate(element)));
    fallback?.focus();
  }, [drawerOpen]);

  return (
    <LazyMotion features={loadMotionFeatures} strict>
      <MotionConfig reducedMotion="user">
        <div className="flex min-h-dvh flex-col bg-background text-foreground">
          {showRouteProgress && (
            <div
              className="core-route-progress"
              role="progressbar"
              aria-label="Loading view"
            >
              <div className="core-route-progress-bar" />
            </div>
          )}

          <TopNav
            theme={theme}
            onSelectTheme={handleSelectTheme}
            activeView={activeView}
            onNavigate={handleNavigate}
            onPrefetchView={prefetchView}
            byokCount={byokProviders.length}
            onOpenByok={openByokDrawer}
            onPrefetchByok={prefetchByokDrawer}
          />

          <div className="flex-1">
            {activeView === "landing" ? (
              <SectionErrorBoundary
                asMain
                resetKey={pathname}
                title="Landing overview failed to load"
              >
                <LandingPage
                  byokCredentials={byokCredentials}
                  onNavigate={handleNavigate}
                  onPrefetchView={prefetchView}
                  onOpenByok={openByokDrawer}
                  onPrefetchByok={prefetchByokDrawer}
                />
              </SectionErrorBoundary>
            ) : (
              <SectionErrorBoundary
                asMain
                resetKey={pathname}
                title="Workspace failed to load"
              >
                <Suspense
                  fallback={<WorkspacePageSkeleton view={activeView} />}
                >
                  {activeView === "race" ? (
                    <RacePlayground byokCredentials={byokCredentials} />
                  ) : activeView === "routing" ? (
                    <RoutingSdkView
                      byokCredentials={byokCredentials}
                      onOpenDocs={(docSlug) =>
                        handleSelectDoc(docSlug ?? "api")
                      }
                    />
                  ) : activeView === "docs" ? (
                    <DocsPage
                      slug={parsedDoc.slug}
                      notFoundSlug={parsedDoc.notFoundSlug}
                      onSelectDoc={handleSelectDoc}
                      onNavigate={(view) => handleNavigate(view)}
                      onOpenByok={openByokDrawer}
                    />
                  ) : activeView === "not-found" ? (
                    <NotFoundPage
                      pathname={pathname}
                      onNavigate={handleNavigate}
                      onPrefetchView={prefetchView}
                    />
                  ) : (
                    <MissionControl
                      byokCredentials={byokCredentials}
                      onOpenByok={openByokDrawer}
                    />
                  )}
                </Suspense>
              </SectionErrorBoundary>
            )}
          </div>

          <AppFooter
            activeView={activeView}
            onNavigate={handleNavigate}
            onPrefetchView={prefetchView}
            onOpenByok={openByokDrawer}
            onPrefetchByok={prefetchByokDrawer}
            onSelectDoc={handleSelectDoc}
          />

          <ConnectionStatusBanner />

          {drawerOpen && (
            <Suspense
              fallback={
                <ByokDrawerSkeleton onClose={() => setDrawerOpen(false)} />
              }
            >
              <ByokDrawer
                open={drawerOpen}
                credentials={byokCredentials}
                onSave={handleSaveByok}
                onClear={handleClearByok}
                onClose={() => {
                  setDrawerOpen(false);
                }}
              />
            </Suspense>
          )}
        </div>
      </MotionConfig>
    </LazyMotion>
  );
}
