import {
  BookOpenIcon,
  FlagIcon,
  KeyRoundIcon,
  MoonIcon,
  SquareTerminalIcon,
  SunIcon,
  WaypointsIcon,
} from "lucide-react";
import { KubikLogo } from "@/components/KubikLogo";
import {
  WORKSPACE_NAV_ITEMS,
  isPlainLeftClick,
  type AppView,
  type RouteView,
} from "@/lib/navigation";
import type { KubikTheme } from "@/lib/theme";

export type { AppView };

interface TopNavProps {
  theme: KubikTheme;
  onToggleTheme: () => void;
  activeView: RouteView;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
  byokCount: number;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

/** Header sign shown on every page. Below 768px the workspaces move to `WorkspaceTabBar`. */
export function TopNav({
  theme,
  onToggleTheme,
  activeView,
  onNavigate,
  onPrefetchView,
  byokCount,
  onOpenByok,
  onPrefetchByok,
}: TopNavProps) {
  const isLanding = activeView === "landing";

  return (
    <header className="core-header sticky top-0 z-30">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      >
        Skip to content
      </a>

      <div className="core-wrap flex min-h-16 items-center justify-between gap-3">
        <a
          href="/"
          aria-current={isLanding ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onNavigate("landing");
          }}
          className="core-brand min-h-11 shrink-0"
        >
          <KubikLogo />
          <span translate="no">Kubik</span>
        </a>

        <nav
          aria-label="Primary"
          className="mr-auto ml-6 hidden items-center gap-1 md:flex lg:ml-10"
        >
          {WORKSPACE_NAV_ITEMS.map((item) => (
            <a
              key={item.view}
              href={item.href}
              aria-current={activeView === item.view ? "page" : undefined}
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
              className="core-nav-link"
            >
              {item.label}
            </a>
          ))}
        </nav>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={onOpenByok}
            onPointerEnter={() => {
              onPrefetchByok?.();
            }}
            onFocus={() => {
              onPrefetchByok?.();
            }}
            aria-label={
              byokCount > 0
                ? `Provider keys (BYOK), ${byokCount} active`
                : "Provider keys (BYOK)"
            }
            className="core-sign-btn"
          >
            <KeyRoundIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="md:hidden lg:inline">
              {byokCount > 0 ? `Keys (${byokCount})` : "Keys"}
            </span>
          </button>

          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={
              theme === "dark"
                ? "Switch to light theme"
                : "Switch to dark theme"
            }
            title={
              theme === "dark"
                ? "Switch to light theme"
                : "Switch to dark theme"
            }
            className="core-sign-btn px-0"
          >
            {theme === "dark" ? (
              <SunIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
            ) : (
              <MoonIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
            )}
          </button>
        </div>
      </div>
    </header>
  );
}

const TAB_META: Record<
  (typeof WORKSPACE_NAV_ITEMS)[number]["view"],
  { label: string; Icon: typeof SunIcon }
> = {
  console: { label: "Console", Icon: SquareTerminalIcon },
  race: { label: "Race", Icon: FlagIcon },
  routing: { label: "Routing", Icon: WaypointsIcon },
  docs: { label: "Docs", Icon: BookOpenIcon },
};

/** Bottom tab bar for phones, hidden from 768px up. */
export function WorkspaceTabBar({
  activeView,
  onNavigate,
}: Pick<TopNavProps, "activeView" | "onNavigate">) {
  return (
    <nav aria-label="Workspaces" className="core-tabbar">
      {WORKSPACE_NAV_ITEMS.map(({ view, href, label }) => {
        const { label: shortLabel, Icon } = TAB_META[view];
        return (
          <a
            key={view}
            href={href}
            title={label}
            aria-current={activeView === view ? "page" : undefined}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onNavigate(view);
            }}
          >
            <Icon className="h-5 w-5" aria-hidden="true" />
            <span>{shortLabel}</span>
          </a>
        );
      })}
    </nav>
  );
}
