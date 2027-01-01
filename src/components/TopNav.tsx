import { useEffect, useRef, useState } from "react";
import { KeyRoundIcon, MenuIcon, XIcon } from "lucide-react";
import { KubikLogo } from "@/components/KubikLogo";
import {
  WORKSPACE_NAV_ITEMS,
  isPlainLeftClick,
  type AppView,
  type RouteView,
} from "@/lib/navigation";
import { THEMES, type KubikTheme } from "@/lib/theme";

export type { AppView };

interface TopNavProps {
  theme: KubikTheme;
  onSelectTheme: (theme: KubikTheme) => void;
  activeView: RouteView;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
  byokCount: number;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

/** Header shown on every page. Below 768px the page links and Provider keys move into a menu. */
export function TopNav({
  theme,
  onSelectTheme,
  activeView,
  onNavigate,
  onPrefetchView,
  byokCount,
  onOpenByok,
  onPrefetchByok,
}: TopNavProps) {
  const isLanding = activeView === "landing";
  const themeIndex = THEMES.findIndex((item) => item.id === theme);
  const nextTheme = THEMES[(themeIndex + 1) % THEMES.length];
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement | null>(null);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setMenuOpen(false);
      menuButtonRef.current?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!headerRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [menuOpen]);

  return (
    <header ref={headerRef} className="core-header sticky top-0 z-30">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-4 focus:z-50 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-primary-foreground"
      >
        Skip to content
      </a>

      <div className="core-wrap flex min-h-17 items-center justify-between gap-3">
        <a
          href="/"
          aria-current={isLanding ? "page" : undefined}
          onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            setMenuOpen(false);
            onNavigate("landing");
          }}
          className="core-brand min-h-11 shrink-0"
        >
          <KubikLogo />
          <span translate="no">Kubik</span>
        </a>

        <nav
          aria-label="Primary"
          className="mr-auto ml-4 hidden items-center md:flex lg:ml-6"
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

        <div className="flex shrink-0 items-center gap-1">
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
                ? `Keys (${byokCount}), Provider keys (BYOK)`
                : "Provider keys (BYOK)"
            }
            data-byok-drawer-trigger
            className="core-sign-btn core-from-md"
          >
            <KeyRoundIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="hidden xl:inline">
              {byokCount > 0 ? `Keys (${byokCount})` : "Keys"}
            </span>
          </button>

          <div
            role="group"
            aria-label="Time of day"
            className="core-from-wide flex"
          >
            {THEMES.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={item.id === theme}
                onClick={() => {
                  onSelectTheme(item.id);
                }}
                className="core-hour"
              >
                <span
                  aria-hidden="true"
                  className="hour-disc"
                  data-hour={item.id}
                />
                {item.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => {
              onSelectTheme(nextTheme.id);
            }}
            aria-label={`${THEMES[themeIndex].label}. Switch to ${nextTheme.label.toLowerCase()}`}
            className="core-sign-btn core-below-wide"
          >
            <span aria-hidden="true" className="hour-disc" data-hour={theme} />
            {THEMES[themeIndex].label}
          </button>

          <button
            ref={menuButtonRef}
            type="button"
            aria-expanded={menuOpen}
            aria-controls="site-menu"
            data-byok-drawer-trigger
            onClick={() => {
              setMenuOpen((open) => !open);
            }}
            className="core-sign-btn core-below-md"
          >
            {menuOpen ? (
              <XIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
            ) : (
              <MenuIcon className="h-5 w-5 shrink-0" aria-hidden="true" />
            )}
            Menu
          </button>
        </div>
      </div>

      <nav
        id="site-menu"
        aria-label="Menu"
        hidden={!menuOpen}
        className="core-menu md:hidden"
      >
        {WORKSPACE_NAV_ITEMS.map((item) => (
          <a
            key={item.view}
            href={item.href}
            aria-current={activeView === item.view ? "page" : undefined}
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              setMenuOpen(false);
              onNavigate(item.view);
            }}
          >
            {item.label}
          </a>
        ))}
        <button
          type="button"
          onClick={() => {
            // Hide the menu first, then hand focus to the menu button so the
            // BYOK drawer has a still-mounted opener to return focus to.
            setMenuOpen(false);
            menuButtonRef.current?.focus();
            onOpenByok();
          }}
        >
          {byokCount > 0
            ? `Provider keys (${byokCount} active)`
            : "Provider keys"}
        </button>
      </nav>
    </header>
  );
}
