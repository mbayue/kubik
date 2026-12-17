import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { AppFooter } from "@/components/AppFooter";
import { LandingPage } from "@/components/LandingPage";
import { TopNav } from "@/components/TopNav";
import { Skeleton } from "@/components/ui/skeleton";
import {
  clearSessionByok,
  getActiveByokProviders,
  readSessionByok,
  writeSessionByok,
  type SessionByokCredentials,
} from "@/lib/byok";
import { parseDocPath, type DocSlug } from "@/lib/docsRoutes";
import { parsePathToView, viewToPath, type AppView } from "@/lib/navigation";
import { applyTheme, readStoredTheme, type KubikTheme } from "@/lib/theme";

const MissionControl = lazy(() =>
  import("@/components/MissionControl").then((module) => ({
    default: module.MissionControl,
  })),
);
const RacePlayground = lazy(() =>
  import("@/components/RacePlayground").then((module) => ({
    default: module.RacePlayground,
  })),
);
const RoutingSdkView = lazy(() =>
  import("@/components/RoutingSdkView").then((module) => ({
    default: module.RoutingSdkView,
  })),
);
const DocsPage = lazy(() =>
  import("@/components/DocsPage").then((module) => ({
    default: module.DocsPage,
  })),
);
const ByokDrawer = lazy(() =>
  import("@/components/ByokDrawer").then((module) => ({
    default: module.ByokDrawer,
  })),
);

function WorkspaceFallback() {
  return (
    <main id="main-content" className="core-wrap flex flex-col gap-5 py-8">
      <Skeleton className="h-10 w-64" />
      <Skeleton className="h-32 w-full" />
      <Skeleton className="h-80 w-full" />
    </main>
  );
}

export default function App() {
  const [theme, setTheme] = useState<KubikTheme>(() => readStoredTheme());
  const [pathname, setPathname] = useState<string>(() =>
    typeof window === "undefined" ? "/" : window.location.pathname,
  );
  const [byokCredentials, setByokCredentials] =
    useState<SessionByokCredentials>(() => readSessionByok());
  const [drawerOpen, setDrawerOpen] = useState(false);

  const activeView = useMemo(() => parsePathToView(pathname), [pathname]);
  const parsedDoc = useMemo(() => parseDocPath(pathname), [pathname]);

  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  useEffect(() => {
    function handlePopState() {
      setPathname(window.location.pathname);
    }
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    if (activeView !== "docs") {
      document.title = "Kubik: Sandbox Router and Mission Control";
    }
  }, [activeView]);

  function handleToggleTheme() {
    const next: KubikTheme = theme === "dark" ? "light" : "dark";
    applyTheme(next);
    setTheme(next);
  }

  function handleNavigate(view: AppView) {
    const targetPath = viewToPath(view);
    if (window.location.pathname !== targetPath || window.location.hash) {
      window.history.pushState(null, "", targetPath);
    }
    setPathname(targetPath);
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function handleSelectDoc(slug: DocSlug, hash?: string) {
    const nextPath = `/docs/${slug}`;
    const fullUrl = hash ? `${nextPath}#${hash}` : nextPath;
    if (`${window.location.pathname}${window.location.hash}` !== fullUrl) {
      window.history.pushState(null, "", fullUrl);
    }
    setPathname(nextPath);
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

  return (
    <div className="flex min-h-dvh flex-col bg-background text-foreground">
      <TopNav
        theme={theme}
        onToggleTheme={handleToggleTheme}
        activeView={activeView}
        onNavigate={handleNavigate}
        byokCount={byokProviders.length}
        onOpenByok={() => {
          setDrawerOpen(true);
        }}
      />

      <div className="flex-1">
        {activeView === "landing" ? (
          <LandingPage
            theme={theme}
            byokCredentials={byokCredentials}
            onNavigate={handleNavigate}
            onOpenByok={() => {
              setDrawerOpen(true);
            }}
          />
        ) : (
          <Suspense fallback={<WorkspaceFallback />}>
            {activeView === "race" ? (
              <RacePlayground byokCredentials={byokCredentials} />
            ) : activeView === "routing" ? (
              <RoutingSdkView
                byokCredentials={byokCredentials}
                onOpenDocs={(docSlug) => handleSelectDoc(docSlug ?? "api")}
              />
            ) : activeView === "docs" ? (
              <DocsPage
                slug={parsedDoc.slug}
                notFoundSlug={parsedDoc.notFoundSlug}
                onSelectDoc={handleSelectDoc}
                onNavigate={(view) => handleNavigate(view)}
                onOpenByok={() => {
                  setDrawerOpen(true);
                }}
              />
            ) : (
              <MissionControl
                byokCredentials={byokCredentials}
                onOpenByok={() => {
                  setDrawerOpen(true);
                }}
              />
            )}
          </Suspense>
        )}
      </div>

      <AppFooter
        activeView={activeView}
        onNavigate={handleNavigate}
        onOpenByok={() => {
          setDrawerOpen(true);
        }}
      />

      {drawerOpen && (
        <Suspense fallback={null}>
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
  );
}
