import { KubikLogo } from "@/components/KubikLogo";
import {
  WORKSPACE_NAV_ITEMS,
  isPlainLeftClick,
  type AppView,
  type RouteView,
} from "@/lib/navigation";

export interface AppFooterProps {
  activeView: RouteView;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

/** Persistent Core print-lab footer shared across `/` and all workspace views. */
export function AppFooter({
  activeView,
  onNavigate,
  onPrefetchView,
  onOpenByok,
  onPrefetchByok,
}: AppFooterProps) {
  return (
    <footer className="border-t border-[var(--core-line)] bg-background">
      <div className="core-wrap flex flex-col justify-between gap-4 py-8 text-sm text-[var(--core-mute)] sm:flex-row sm:items-center">
        <div className="flex flex-wrap items-center gap-3">
          <a
            href="/"
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onNavigate("landing");
            }}
            className="inline-flex min-h-11 items-center gap-2 font-display text-[20px] font-[680] tracking-[-1px] text-[var(--core-fg)] transition-colors duration-150 hover:text-[var(--core-accent)] sm:min-h-10"
          >
            <KubikLogo className="h-5 w-5 text-[var(--core-accent)]" />
            <span translate="no">Kubik</span>
          </a>
          <span className="text-[13px]">
            Sandbox Router, Race Playground, and Mission Control.
          </span>
        </div>

        <nav
          aria-label="Footer navigation"
          className="flex flex-wrap items-center gap-1.5"
        >
          {WORKSPACE_NAV_ITEMS.map((item) => {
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
                className={`inline-flex min-h-11 items-center rounded-[5px] px-2.5 text-[13px] transition-colors duration-150 sm:min-h-10 ${
                  active
                    ? "font-medium text-[var(--core-accent)]"
                    : "text-[var(--core-mute)] hover:text-[var(--core-fg)]"
                }`}
              >
                {item.label}
              </a>
            );
          })}
          <button
            type="button"
            onClick={onOpenByok}
            onPointerEnter={() => {
              onPrefetchByok?.();
            }}
            onFocus={() => {
              onPrefetchByok?.();
            }}
            className="inline-flex min-h-11 items-center rounded-[5px] px-2.5 text-[13px] text-[var(--core-mute)] transition-colors duration-150 hover:text-[var(--core-fg)] sm:min-h-10"
          >
            Provider keys (BYOK)
          </button>
        </nav>
      </div>
    </footer>
  );
}
