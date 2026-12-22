import {
  ArrowUpRightIcon,
  KeyRoundIcon,
  MoonIcon,
  SunIcon,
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

/** Persistent application header aligned with the Core print-lab visual language. */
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
    <header className="core-header sticky top-0 z-30 backdrop-blur-md">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      >
        Skip to content
      </a>

      <div className="core-wrap core-header-inner flex flex-wrap items-center justify-between gap-x-2 gap-y-1 py-2 md:flex-nowrap md:py-0">
        <a
          href="/"
          aria-current={isLanding ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onNavigate("landing");
          }}
          className="core-brand order-1 min-h-11 shrink-0"
        >
          <KubikLogo />
          <span translate="no">Kubik</span>
        </a>

        <nav
          aria-label="Primary"
          className="order-3 flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-0.5 border-t border-[var(--core-line)] pt-1.5 pb-1 sm:justify-start sm:gap-5 md:order-2 md:mr-auto md:ml-3 md:w-auto md:flex-nowrap md:gap-4 md:overflow-visible md:border-t-0 md:py-0 lg:ml-[5.5vw] lg:gap-[2.6vw]"
        >
          {WORKSPACE_NAV_ITEMS.map((item) => {
            if (isLanding && item.view === "console") {
              return (
                <a
                  key="providers"
                  href="#providers"
                  className="inline-flex min-h-11 shrink-0 items-center text-[13px] sm:text-[14px] font-[550] tracking-[-0.02em] text-[var(--core-fg)] whitespace-nowrap decoration-2 underline-offset-8 hover:underline"
                >
                  Providers
                </a>
              );
            }
            const active = activeView === item.view;
            return (
              <a
                key={item.view}
                href={item.href}
                aria-current={active ? "page" : undefined}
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
                className={`inline-flex min-h-11 shrink-0 items-center text-[13px] sm:text-[14px] font-[550] tracking-[-0.02em] whitespace-nowrap decoration-2 underline-offset-8 ${
                  active
                    ? "text-[var(--core-accent)] underline"
                    : "text-[var(--core-fg)] hover:underline"
                }`}
              >
                {item.label}
              </a>
            );
          })}
        </nav>

        <div className="order-2 flex shrink-0 items-center gap-1 sm:gap-2 lg:gap-3 md:order-3">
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
                ? `Provider keys (BYOK) · ${byokCount} active`
                : "Provider keys (BYOK)"
            }
            className={`inline-flex min-h-11 items-center gap-1.5 rounded-[6px] border px-2.5 text-[13px] font-[540] tracking-[-0.015em] transition-colors duration-150 sm:px-3 md:min-h-10 ${
              byokCount > 0
                ? "border-[var(--core-segment-active-border)] bg-[var(--core-segment-active-bg)] text-[var(--core-accent)] hover:border-[var(--core-accent)]"
                : "border-[var(--core-line)] bg-transparent text-[var(--core-fg)] hover:border-[var(--core-fg)] hover:bg-[var(--core-surface)]"
            }`}
          >
            <KeyRoundIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">BYOK</span>
            {byokCount > 0 && (
              <span className="hidden sm:inline tabular-nums font-mono text-[12px] font-semibold">
                ({byokCount})
              </span>
            )}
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
            className="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-[6px] border border-[var(--core-line)] bg-transparent px-2.5 text-[13px] font-[540] text-[var(--core-fg)] transition-colors duration-150 hover:border-[var(--core-fg)] hover:bg-[var(--core-surface)] md:min-h-10 md:min-w-10"
          >
            {theme === "dark" ? (
              <SunIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            ) : (
              <MoonIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            )}
            <span className="sr-only">
              {theme === "dark" ? "Light" : "Dark"}
            </span>
          </button>

          {isLanding && (
            <a
              href="/console"
              onPointerEnter={() => {
                onPrefetchView?.("console");
              }}
              onFocus={() => {
                onPrefetchView?.("console");
              }}
              onClick={(event) => {
                if (!isPlainLeftClick(event)) return;
                event.preventDefault();
                onNavigate("console");
              }}
              className="core-cta core-console-button"
            >
              <span>Open console</span>
              <ArrowUpRightIcon
                className="h-4 w-4 shrink-0"
                aria-hidden="true"
              />
            </a>
          )}
        </div>
      </div>
    </header>
  );
}
