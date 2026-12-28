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

/** Footer shared across `/` and all workspace views. */
export function AppFooter({
  activeView,
  onNavigate,
  onPrefetchView,
  onOpenByok,
  onPrefetchByok,
}: AppFooterProps) {
  return (
    <footer className="core-has-tabbar mt-10 border-t border-[var(--core-line)]">
      <div className="core-wrap flex flex-col justify-between gap-4 py-8 text-sm text-[var(--core-mute)] sm:flex-row sm:items-center">
        <div className="flex flex-wrap items-center gap-3">
          <a
            href="/"
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onNavigate("landing");
            }}
            className="inline-flex min-h-11 items-center gap-2 text-[20px] font-extrabold tracking-[-0.04em] text-[var(--core-fg)] sm:min-h-10"
          >
            <KubikLogo className="h-5 w-5" />
            <span translate="no">Kubik</span>
          </a>
          <span className="text-[14px]">One command, any sandbox.</span>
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
                className={`inline-flex min-h-11 items-center rounded-[5px] px-2.5 text-[14px] transition-colors duration-150 sm:min-h-10 ${
                  active
                    ? "font-bold text-[var(--core-fg)]"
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
            className="inline-flex min-h-11 items-center rounded-[5px] px-2.5 text-[14px] text-[var(--core-mute)] transition-colors duration-150 hover:text-[var(--core-fg)] sm:min-h-10"
          >
            Provider keys (BYOK)
          </button>
        </nav>
      </div>
    </footer>
  );
}
