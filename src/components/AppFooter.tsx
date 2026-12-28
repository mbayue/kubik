import type { MouseEvent } from "react";
import { DitherScene } from "@/components/DitherScene";
import { KubikLogo } from "@/components/KubikLogo";
import type { DocSlug } from "@/lib/docsRoutes";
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
  onSelectDoc: (slug: DocSlug) => void;
}

const DOC_LINKS: ReadonlyArray<{ slug: DocSlug; label: string }> = [
  { slug: "quickstart", label: "Quickstart" },
  { slug: "api", label: "HTTP API" },
  { slug: "sdk", label: "TypeScript SDK" },
  { slug: "mcp", label: "MCP server" },
];

const PROJECT_LINKS = [
  { href: "https://github.com/mbayue/kubik", label: "GitHub" },
  { href: "https://www.npmjs.com/package/@kubik-dev/sdk", label: "npm" },
] as const;

/** Footer shared by every page: links in the sky, the desert of sandboxes below. */
export function AppFooter({
  activeView,
  onNavigate,
  onPrefetchView,
  onOpenByok,
  onPrefetchByok,
  onSelectDoc,
}: AppFooterProps) {
  const follow =
    (action: () => void) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (!isPlainLeftClick(event)) return;
      event.preventDefault();
      action();
    };

  return (
    <footer
      className="core-footer core-has-tabbar"
      data-size={activeView === "landing" ? "full" : undefined}
    >
      <div className="core-wrap grid grid-cols-2 gap-x-6 gap-y-9 pt-14 md:grid-cols-[minmax(0,1fr)_auto_auto_auto] md:gap-x-16 lg:gap-x-24">
        <div className="col-span-2 md:col-span-1">
          <a
            href="/"
            onClick={follow(() => onNavigate("landing"))}
            className="core-brand min-h-11"
          >
            <KubikLogo />
            <span translate="no">Kubik</span>
          </a>
          <p className="mt-3 max-w-[30ch] text-[16px] leading-snug text-[var(--scene-soft)]">
            One command, any sandbox. Route code by speed, cost or failover.
          </p>
        </div>

        <nav aria-label="Footer navigation" className="core-footer-col">
          <h2>Product</h2>
          {WORKSPACE_NAV_ITEMS.filter((item) => item.view !== "docs").map(
            (item) => (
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
                onClick={follow(() => onNavigate(item.view))}
              >
                <span>{item.label}</span>
              </a>
            ),
          )}
          <button
            type="button"
            onClick={onOpenByok}
            onPointerEnter={() => {
              onPrefetchByok?.();
            }}
            onFocus={() => {
              onPrefetchByok?.();
            }}
          >
            <span>Provider keys (BYOK)</span>
          </button>
        </nav>

        <nav aria-label="Docs links" className="core-footer-col">
          <h2>Docs</h2>
          {DOC_LINKS.map((link) => (
            <a
              key={link.slug}
              href={`/docs/${link.slug}`}
              onPointerEnter={() => {
                onPrefetchView?.("docs");
              }}
              onClick={follow(() => onSelectDoc(link.slug))}
            >
              <span>{link.label}</span>
            </a>
          ))}
        </nav>

        <nav aria-label="Project links" className="core-footer-col">
          <h2>Project</h2>
          {PROJECT_LINKS.map((link) => (
            <a key={link.href} href={link.href} rel="noreferrer">
              <span>{link.label}</span>
            </a>
          ))}
        </nav>
      </div>
      <div className="core-footer-art">
        <DitherScene
          scene="horizon"
          focus={[0.5, 0.75]}
          cubes="drift"
          className="is-faded"
        />
      </div>
    </footer>
  );
}
