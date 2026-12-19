import { ArrowLeftIcon, ArrowUpRightIcon, HomeIcon } from "lucide-react";
import {
  WORKSPACE_NAV_ITEMS,
  isPlainLeftClick,
  viewToPath,
  type AppView,
} from "@/lib/navigation";

export interface NotFoundPageProps {
  pathname: string;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
}

interface RecoveryRoute {
  view: AppView;
  href: string;
  label: string;
  description: string;
}

const ROUTE_DESCRIPTIONS: Record<AppView, string> = {
  landing:
    "Interactive Sandbox Router workbench, Route Preview, and live Provider fleet",
  console: "Live Runs, stateful Sessions, Sandbox Leases, and kill controls",
  race: "Side-by-side multi-Provider command racing and Routing Policy promotion",
  routing:
    "Workspace Routing Policies, API keys, and TypeScript SDK quickstart",
  docs: "Developer guides covering Routing, Providers, Sessions, HTTP API, SDK, and MCP",
};

const RECOVERY_ROUTES: ReadonlyArray<RecoveryRoute> = [
  {
    view: "landing",
    href: viewToPath("landing"),
    label: "Overview",
    description: ROUTE_DESCRIPTIONS.landing,
  },
  ...WORKSPACE_NAV_ITEMS.map((item) => ({
    view: item.view,
    href: viewToPath(item.view),
    label: item.label,
    description: ROUTE_DESCRIPTIONS[item.view],
  })),
];

function formatRequestedPath(raw: string): string {
  const trimmed = raw.trim() || "/";
  if (trimmed.length <= 120) {
    return trimmed;
  }
  return `${trimmed.slice(0, 117)}...`;
}

/** Dedicated Core Print-Lab 404 Not Found recovery view for unknown SPA routes. */
export function NotFoundPage({
  pathname,
  onNavigate,
  onPrefetchView,
}: NotFoundPageProps) {
  const displayPath = formatRequestedPath(pathname);

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 py-8 sm:py-12"
    >
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
        <div className="min-w-0">
          <div className="core-kicker mb-2">404 / Route not found</div>
          <h1 className="core-workspace-h1">Page not found</h1>
          <p className="mt-1.5 max-w-2xl text-[15px] leading-relaxed text-[var(--core-mute)]">
            No page matches this path. Return to the overview or open one of the
            pages below.
          </p>
        </div>

        <div className="core-panel flex min-w-0 flex-col gap-0.5 px-3.5 py-2.5 font-mono text-[12px] lg:max-w-md lg:shrink-0">
          <span className="text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
            Requested path
          </span>
          <strong className="font-medium break-all text-[var(--core-fg)]">
            {displayPath}
          </strong>
        </div>
      </div>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="core-terminal">
            <div className="core-term-head">
              <span>Route diagnostics</span>
              <span>Unmatched route</span>
            </div>
            <div className="flex flex-col gap-1.5 px-4 py-4 font-mono text-[13px] leading-relaxed">
              <div
                className="break-all"
                style={{ color: "var(--terminal-muted)" }}
              >
                path: {displayPath}
              </div>
              <div
                className="break-words"
                style={{ color: "var(--terminal-err)" }}
              >
                not_found: no matching page for this path
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <a
              href={viewToPath("landing")}
              onPointerEnter={() => {
                onPrefetchView?.("landing");
              }}
              onFocus={() => {
                onPrefetchView?.("landing");
              }}
              onClick={(event) => {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                onNavigate("landing");
              }}
              className="core-cta min-h-11"
            >
              <HomeIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Back to overview</span>
            </a>

            <button
              type="button"
              onClick={() => {
                if (
                  typeof window !== "undefined" &&
                  window.history.length > 1
                ) {
                  window.history.back();
                } else {
                  onNavigate("landing");
                }
              }}
              className="core-btn-secondary min-h-11"
            >
              <ArrowLeftIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Go back</span>
            </button>
          </div>
        </div>

        <section
          aria-labelledby="not-found-routes-heading"
          className="core-panel min-w-0"
        >
          <div className="core-panel-head">
            <h2 id="not-found-routes-heading" className="core-panel-title">
              Available pages
            </h2>
            <span className="font-mono text-[12px] text-[var(--core-mute)]">
              {RECOVERY_ROUTES.length} pages
            </span>
          </div>

          <ul className="divide-y divide-[var(--core-line)]">
            {RECOVERY_ROUTES.map((item) => (
              <li key={item.view}>
                <a
                  href={item.href}
                  onPointerEnter={() => {
                    onPrefetchView?.(item.view);
                  }}
                  onFocus={() => {
                    onPrefetchView?.(item.view);
                  }}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    event.preventDefault();
                    onNavigate(item.view);
                  }}
                  className="flex min-h-11 items-center justify-between gap-3 px-4 py-3 transition-colors duration-150 hover:bg-[var(--core-paper)]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-2">
                      <span className="text-[14px] font-medium text-[var(--core-fg)]">
                        {item.label}
                      </span>
                      <span className="font-mono text-[12px] text-[var(--core-accent)]">
                        {item.href}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[13px] leading-snug text-[var(--core-mute)]">
                      {item.description}
                    </p>
                  </div>
                  <ArrowUpRightIcon
                    className="h-4 w-4 shrink-0 text-[var(--core-mute)]"
                    aria-hidden="true"
                  />
                </a>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
