import { useEffect, useMemo, useState } from "react";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CopyIcon,
  KeyRoundIcon,
  SearchIcon,
  XIcon,
} from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import {
  DOC_GROUPS,
  filterDocsIndex,
  getDocsPages,
  type DocActionTarget,
  type DocBlock,
  type DocPage,
} from "@/lib/docsContent";
import type { DocSlug } from "@/lib/docsRoutes";
import { isPlainLeftClick, viewToPath, type AppView } from "@/lib/navigation";
import { getConvexHttpBaseUrl } from "@/lib/runDisplay";
import { useCopyFeedback } from "@/lib/useCopyFeedback";

function decodeHashFragment(rawHash: string): string {
  const stripped = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

export interface DocsPageProps {
  slug: DocSlug;
  notFoundSlug: string | null;
  onSelectDoc: (slug: DocSlug, hash?: string) => void;
  onNavigate: (view: Exclude<AppView, "docs">) => void;
  onOpenByok: () => void;
}

interface DocsNavPanelProps {
  pages: ReadonlyArray<DocPage>;
  activeSlug: DocSlug;
  searchQuery: string;
  onSearchChange: (value: string) => void;
  onPickDoc: (slug: DocSlug, hash?: string) => void;
  inputId: string;
}

function DocsNavPanel({
  pages,
  activeSlug,
  searchQuery,
  onSearchChange,
  onPickDoc,
  inputId,
}: DocsNavPanelProps) {
  const matches = useMemo(
    () => filterDocsIndex(pages, searchQuery),
    [pages, searchQuery],
  );
  const hasFilter = searchQuery.trim().length > 0;

  return (
    <div className="flex flex-col gap-4">
      <div className="relative">
        <label htmlFor={inputId} className="sr-only">
          Filter documentation
        </label>
        <SearchIcon
          className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[var(--core-mute)]"
          aria-hidden="true"
        />
        <Input
          id={inputId}
          name="docsFilter"
          autoComplete="off"
          spellCheck={false}
          value={searchQuery}
          onChange={(event) => onSearchChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape" && searchQuery) {
              event.preventDefault();
              onSearchChange("");
            }
          }}
          placeholder="Filter guides & endpoints…"
          aria-label="Filter documentation"
          className="min-h-11 bg-[var(--core-paper)] pr-12 pl-9 text-sm md:pr-9"
        />
        {hasFilter && (
          <button
            type="button"
            onClick={() => onSearchChange("")}
            aria-label="Clear documentation filter"
            className="absolute top-1/2 right-0 inline-flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-[5px] text-[var(--core-mute)] transition-colors hover:text-[var(--core-fg)] md:right-1.5 md:h-8 md:w-8"
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {matches.length === 0 ? (
        <div className="border-t border-[var(--core-line)] pt-3 text-[13px] text-[var(--core-mute)]">
          <p>
            No docs match “{searchQuery.trim()}”. Clear the filter to see all{" "}
            {pages.length} guides.
          </p>
          <button
            type="button"
            onClick={() => onSearchChange("")}
            className="core-chip-btn mt-2.5 min-h-11 w-full md:min-h-9"
          >
            Clear filter
          </button>
        </div>
      ) : (
        <nav
          aria-label="Documentation chapters"
          className="flex flex-col gap-5"
        >
          {DOC_GROUPS.map((group) => {
            const groupMatches = matches.filter(
              (entry) => entry.page.group === group,
            );
            if (groupMatches.length === 0) return null;

            return (
              <div key={group} className="flex flex-col gap-1.5">
                <span className="px-2 font-mono text-[11px] font-bold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                  {group}
                </span>
                <div className="flex flex-col gap-1">
                  {groupMatches.map(({ page, matchingSections }) => {
                    const isActive = page.slug === activeSlug;
                    return (
                      <div key={page.slug} className="flex flex-col gap-1">
                        <a
                          href={`/docs/${page.slug}`}
                          aria-current={isActive ? "page" : undefined}
                          onClick={(event) => {
                            if (!isPlainLeftClick(event)) return;
                            event.preventDefault();
                            onPickDoc(page.slug);
                          }}
                          className={`flex min-h-11 items-center justify-between gap-2 rounded-[6px] border px-3 py-2 text-[13px] font-medium transition-colors md:min-h-9 ${
                            isActive
                              ? "border-[var(--core-segment-active-border)] bg-[var(--core-segment-active-bg)] text-[var(--core-accent)]"
                              : "border-transparent text-[var(--core-fg)] hover:border-[var(--core-line)] hover:bg-[var(--core-surface)]"
                          }`}
                        >
                          <span className="truncate">{page.title}</span>
                          <span className="font-mono text-[11px] text-[var(--core-mute)]">
                            {page.chapter}
                          </span>
                        </a>

                        {hasFilter && matchingSections.length > 0 && (
                          <div className="ml-3 flex flex-col gap-0.5 border-l border-[var(--core-line)] pl-2.5">
                            {matchingSections.map((sec) => (
                              <a
                                key={`${page.slug}-${sec.id}`}
                                href={`/docs/${page.slug}#${sec.id}`}
                                onClick={(event) => {
                                  if (!isPlainLeftClick(event)) return;
                                  event.preventDefault();
                                  onPickDoc(page.slug, sec.id);
                                }}
                                className="flex min-h-11 items-center py-1 text-[13px] text-[var(--core-mute)] transition-colors hover:text-[var(--core-accent)] md:min-h-8"
                              >
                                {sec.title}
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </nav>
      )}
    </div>
  );
}

interface DocsCodeBlockProps {
  block: Extract<DocBlock, { kind: "code" }>;
  blockKey: string;
  copiedKey: string | null;
  onCopy: (key: string, value: string) => Promise<void>;
}

function DocsCodeBlock({
  block,
  blockKey,
  copiedKey,
  onCopy,
}: DocsCodeBlockProps) {
  const [selectedTab, setSelectedTab] = useState(0);
  const tabs = "tabs" in block && block.tabs ? block.tabs : null;
  const activeTab = tabs ? (tabs[selectedTab] ?? tabs[0]) : null;
  const displayCode = activeTab
    ? activeTab.code
    : "code" in block && block.code
      ? block.code
      : "";
  const isCopied = copiedKey === blockKey;

  return (
    <div className="core-terminal flex flex-col">
      <div className="core-term-head">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-mono text-[12px] font-medium text-[var(--terminal-fg)]">
            {block.title}
          </span>
          {tabs && (
            <div
              role="group"
              aria-label={`${block.title} format`}
              className="flex items-center gap-1"
            >
              {tabs.map((tab, idx) => {
                const active = idx === selectedTab;
                return (
                  <button
                    key={tab.label}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setSelectedTab(idx)}
                    className={`core-term-btn ${
                      active
                        ? "border-white/60 bg-white/15 text-white"
                        : "text-[var(--terminal-muted)]"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        <button
          type="button"
          className="core-term-btn"
          aria-label={
            isCopied ? `Copied ${block.title}` : `Copy ${block.title}`
          }
          onClick={() => {
            void onCopy(blockKey, displayCode);
          }}
        >
          {isCopied ? (
            <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          <span>{isCopied ? "Copied" : "Copy"}</span>
        </button>
      </div>

      <pre className="overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed">
        <code>{displayCode}</code>
      </pre>
    </div>
  );
}

/** Developer documentation workspace styled in the Core Print-Lab system. */
export function DocsPage({
  slug,
  notFoundSlug,
  onSelectDoc,
  onNavigate,
  onOpenByok,
}: DocsPageProps) {
  const httpBaseUrl = getConvexHttpBaseUrl();
  const pages = useMemo(() => getDocsPages(httpBaseUrl), [httpBaseUrl]);
  const activeIndex = Math.max(
    0,
    pages.findIndex((page) => page.slug === slug),
  );
  const activePage = pages[activeIndex] ?? pages[0];
  const prevPage = activeIndex > 0 ? pages[activeIndex - 1] : null;
  const nextPage =
    activeIndex < pages.length - 1 ? pages[activeIndex + 1] : null;

  const [searchQuery, setSearchQuery] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [observedSection, setObservedSection] = useState<{
    slug: DocSlug;
    id: string;
  } | null>(null);
  const {
    copiedKey,
    copyError,
    copy: handleCopy,
  } = useCopyFeedback({
    resetMs: 1800,
    errorMessage:
      "Clipboard copy is blocked in this browser context. Select the code block text and copy manually.",
  });

  const activeSectionId =
    observedSection?.slug === activePage.slug
      ? observedSection.id
      : (activePage.sections[0]?.id ?? "");

  useEffect(() => {
    document.title = `Kubik Docs: ${activePage.title}`;
  }, [activePage.title]);

  useEffect(() => {
    const rawHash = window.location.hash;
    if (!rawHash) return;
    const targetId = decodeHashFragment(rawHash);
    if (!targetId) return;
    const el = document.getElementById(targetId);
    if (!el) return;
    const rafId = window.requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: "auto" });
      setObservedSection({ slug: activePage.slug, id: targetId });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activePage.slug]);

  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const sectionEls = activePage.sections
      .map((sec) => document.getElementById(sec.id))
      .filter((el): el is HTMLElement => el !== null);
    if (sectionEls.length === 0) return;

    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((entry) => entry.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]?.target.id) {
          setObservedSection({
            slug: activePage.slug,
            id: visible[0].target.id,
          });
        }
      },
      { rootMargin: "-96px 0px -65% 0px", threshold: 0.05 },
    );

    for (const el of sectionEls) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [activePage]);

  function handlePickDoc(nextSlug: DocSlug, hash?: string) {
    setMobileMenuOpen(false);
    onSelectDoc(nextSlug, hash);
  }

  function handleAction(target: DocActionTarget) {
    if (target.type === "byok") {
      onOpenByok();
      return;
    }
    if (target.type === "doc") {
      handlePickDoc(target.slug);
      return;
    }
    onNavigate(target.view);
  }

  function renderDocBlock(block: DocBlock, blockKey: string) {
    switch (block.kind) {
      case "paragraph":
        return (
          <p
            key={blockKey}
            className="max-w-[65ch] text-[15px] leading-[1.68] text-[var(--core-fg)]"
          >
            {block.text}
          </p>
        );
      case "bullets":
        return (
          <ul
            key={blockKey}
            className="core-panel divide-y divide-[var(--core-line)]"
          >
            {block.items.map((item, idx) => (
              <li
                key={`${blockKey}-item-${idx}`}
                className="flex flex-col gap-1 px-4 py-3 text-[14px] leading-[1.55]"
              >
                {item.label && (
                  <span className="text-[13px] font-semibold text-[var(--core-accent)]">
                    {item.label}
                  </span>
                )}
                <span className="max-w-[65ch] text-[var(--core-fg)]">
                  {item.text}
                </span>
              </li>
            ))}
          </ul>
        );
      case "callout": {
        const isWarn = block.tone === "warning";
        return (
          <div
            key={blockKey}
            role="note"
            className="rounded-[8px] border border-[var(--core-line)] bg-[var(--core-surface)] p-4"
            style={isWarn ? { borderColor: "var(--status-warn)" } : undefined}
          >
            <div className="mb-1 flex flex-wrap items-baseline gap-2">
              <span
                className="font-mono text-[11px] font-bold tracking-[0.08em] uppercase"
                style={{
                  color: isWarn ? "var(--status-warn)" : "var(--core-accent)",
                }}
              >
                {isWarn ? "Important" : "Note"}
              </span>
              <span className="text-[13px] font-semibold text-[var(--core-fg)]">
                {block.title}
              </span>
            </div>
            <p className="max-w-[65ch] text-[14px] leading-[1.6] text-[var(--core-fg)]">
              {block.text}
            </p>
          </div>
        );
      }
      case "code":
        return (
          <DocsCodeBlock
            key={blockKey}
            block={block}
            blockKey={blockKey}
            copiedKey={copiedKey}
            onCopy={handleCopy}
          />
        );
      case "table":
        return (
          <div key={blockKey} className="core-panel overflow-hidden">
            <div className="core-panel-head">
              <span className="core-panel-title">{block.caption}</span>
            </div>
            <div className="overflow-x-auto overscroll-x-contain">
              <table className="w-full min-w-[520px] tabular-nums border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-[var(--core-line)] bg-[var(--core-paper)]">
                    {block.columns.map((col) => (
                      <th
                        key={col}
                        scope="col"
                        className="px-4 py-2.5 font-mono text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase"
                      >
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--core-line)]">
                  {block.rows.map((row, rowIdx) => (
                    <tr key={`${blockKey}-row-${rowIdx}`} className="align-top">
                      {row.map((cell, cellIdx) => (
                        <td
                          key={`${blockKey}-r-${rowIdx}-c-${cellIdx}`}
                          className={`px-4 py-2.5 leading-[1.5] ${
                            cellIdx === 0
                              ? "font-mono text-[12px] font-semibold text-[var(--core-fg)]"
                              : "text-[var(--core-fg)]"
                          }`}
                        >
                          {cell}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        );
      case "endpoints":
        return (
          <div
            key={blockKey}
            className="core-panel divide-y divide-[var(--core-line)]"
          >
            {block.items.map((endpoint) => (
              <div
                key={`${endpoint.method}-${endpoint.path}`}
                className="flex flex-col gap-2 px-4 py-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span
                      className="core-docs-method"
                      data-method={endpoint.method}
                    >
                      {endpoint.method}
                    </span>
                    <code className="font-mono text-[13px] font-semibold break-all text-[var(--core-fg)]">
                      {endpoint.path}
                    </code>
                  </div>
                  <span className="font-mono text-xs text-[var(--core-mute)]">
                    {endpoint.scope.startsWith("any ")
                      ? endpoint.scope
                      : `scope: ${endpoint.scope}`}
                  </span>
                </div>
                <p className="text-[14px] leading-[1.55] text-[var(--core-fg)]">
                  {endpoint.summary}
                </p>
                {endpoint.notes && (
                  <p className="font-mono text-[12px] text-[var(--core-mute)]">
                    {endpoint.notes}
                  </p>
                )}
              </div>
            ))}
          </div>
        );
      case "actions":
        return (
          <div key={blockKey} className="flex flex-wrap items-center gap-2.5">
            {block.items.map((item) => {
              if (item.target.type === "byok") {
                return (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => handleAction(item.target)}
                    className="core-btn-secondary min-h-11 px-4 text-[13px]"
                  >
                    {item.label}
                  </button>
                );
              }
              const href =
                item.target.type === "doc"
                  ? `/docs/${item.target.slug}`
                  : viewToPath(item.target.view);
              return (
                <a
                  key={item.label}
                  href={href}
                  onClick={(event) => {
                    if (!isPlainLeftClick(event)) return;
                    event.preventDefault();
                    handleAction(item.target);
                  }}
                  className="core-btn-secondary min-h-11 px-4 text-[13px]"
                >
                  {item.label}
                </a>
              );
            })}
          </div>
        );
      default: {
        const _exhaustive: never = block;
        return _exhaustive;
      }
    }
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 py-7 sm:py-9"
    >
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
        <div className="flex max-w-3xl flex-col gap-2">
          <span className="core-kicker">{activePage.kicker}</span>
          <h1 className="core-workspace-h1 font-display">{activePage.title}</h1>
          <p className="text-[15px] leading-[1.55] text-[var(--core-mute)]">
            {activePage.summary}
          </p>
        </div>

        <div className="core-panel flex shrink-0 flex-wrap items-center gap-3 px-4 py-3 text-xs">
          <div className="flex flex-col gap-0.5">
            <span className="font-mono text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
              HTTP endpoint
            </span>
            <span className="font-mono text-[13px] font-semibold break-all text-[var(--core-fg)]">
              {httpBaseUrl}
            </span>
          </div>
          <div className="hidden h-7 w-[1px] bg-[var(--core-line)] sm:block" />
          <a
            href="/routing"
            onClick={(event) => {
              if (!isPlainLeftClick(event)) return;
              event.preventDefault();
              onNavigate("routing");
            }}
            className="core-btn-secondary"
            data-size="sm"
          >
            <KeyRoundIcon className="h-3.5 w-3.5" aria-hidden="true" />
            <span>API keys</span>
          </a>
        </div>
      </div>

      {notFoundSlug !== null && (
        <Alert>
          <AlertDescription>
            Documentation page “/docs/{notFoundSlug}” does not exist. Showing
            Quickstart instead, or pick any guide from the navigation menu.
          </AlertDescription>
        </Alert>
      )}

      {copyError && (
        <Alert variant="destructive">
          <AlertDescription>{copyError}</AlertDescription>
        </Alert>
      )}

      <div className="md:hidden">
        <button
          type="button"
          aria-expanded={mobileMenuOpen}
          aria-controls="mobile-docs-nav"
          onClick={() => setMobileMenuOpen((prev) => !prev)}
          className="core-panel flex min-h-11 w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-medium text-[var(--core-fg)]"
        >
          <span>Docs menu: {activePage.title}</span>
          {mobileMenuOpen ? (
            <ChevronUpIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          ) : (
            <ChevronDownIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
          )}
        </button>

        {mobileMenuOpen && (
          <div id="mobile-docs-nav" className="core-panel mt-2 p-4">
            <DocsNavPanel
              pages={pages}
              activeSlug={activePage.slug}
              searchQuery={searchQuery}
              onSearchChange={setSearchQuery}
              onPickDoc={handlePickDoc}
              inputId="mobile-docs-search"
            />
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 items-start gap-8 md:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[240px_minmax(0,1fr)_200px]">
        <aside className="sticky top-28 hidden max-h-[calc(100dvh-8rem)] overflow-y-auto overscroll-contain p-1 pr-2 md:block">
          <DocsNavPanel
            pages={pages}
            activeSlug={activePage.slug}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            onPickDoc={handlePickDoc}
            inputId="desktop-docs-search"
          />
        </aside>

        <article className="flex min-w-0 max-w-[78ch] flex-col gap-10">
          {activePage.sections.map((section) => (
            <section
              key={section.id}
              id={section.id}
              aria-labelledby={`heading-${section.id}`}
              className="flex scroll-mt-28 flex-col gap-4 border-b border-[var(--core-line)] pb-8 last:border-b-0 last:pb-2"
            >
              <h2
                id={`heading-${section.id}`}
                className="font-display text-[22px] font-[620] tracking-[-0.025em] text-balance text-[var(--core-fg)]"
              >
                {section.title}
              </h2>

              {section.blocks.map((block, blockIdx) =>
                renderDocBlock(
                  block,
                  `${activePage.slug}-${section.id}-${blockIdx}`,
                ),
              )}
            </section>
          ))}

          <nav
            aria-label="Guide pagination"
            className="grid grid-cols-1 gap-3 border-t border-[var(--core-line)] pt-6 sm:grid-cols-2"
          >
            {prevPage ? (
              <a
                href={`/docs/${prevPage.slug}`}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) return;
                  event.preventDefault();
                  handlePickDoc(prevPage.slug);
                }}
                className="core-panel flex min-h-14 flex-col items-start gap-1 px-4 py-3 text-left no-underline transition-colors hover:border-[var(--core-accent)]"
              >
                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
                  <ChevronLeftIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Previous</span>
                </span>
                <span className="text-sm font-semibold text-[var(--core-fg)]">
                  {prevPage.title}
                </span>
              </a>
            ) : (
              <div />
            )}

            {nextPage ? (
              <a
                href={`/docs/${nextPage.slug}`}
                onClick={(event) => {
                  if (!isPlainLeftClick(event)) return;
                  event.preventDefault();
                  handlePickDoc(nextPage.slug);
                }}
                className="core-panel flex min-h-14 flex-col items-end gap-1 px-4 py-3 text-right no-underline transition-colors hover:border-[var(--core-accent)]"
              >
                <span className="inline-flex items-center gap-1 font-mono text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
                  <span>Next</span>
                  <ChevronRightIcon
                    className="h-3.5 w-3.5"
                    aria-hidden="true"
                  />
                </span>
                <span className="text-sm font-semibold text-[var(--core-fg)]">
                  {nextPage.title}
                </span>
              </a>
            ) : (
              <div />
            )}
          </nav>
        </article>

        <aside
          aria-label="On this page"
          className="sticky top-28 hidden max-h-[calc(100dvh-8rem)] overflow-y-auto overscroll-contain border-l border-[var(--core-line)] py-1 pr-1 pl-4 xl:block"
        >
          <span className="font-mono text-[11px] font-bold tracking-[0.08em] text-[var(--core-mute)] uppercase">
            On this page
          </span>
          <ul className="mt-2.5 flex flex-col gap-1">
            {activePage.sections.map((sec) => {
              const active = sec.id === activeSectionId;
              return (
                <li key={sec.id}>
                  <a
                    href={`/docs/${activePage.slug}#${sec.id}`}
                    aria-current={active ? "location" : undefined}
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) return;
                      event.preventDefault();
                      setObservedSection({ slug: activePage.slug, id: sec.id });
                      onSelectDoc(activePage.slug, sec.id);
                    }}
                    className={`block py-1 text-[13px] leading-snug transition-colors ${
                      active
                        ? "font-semibold text-[var(--core-accent)]"
                        : "text-[var(--core-mute)] hover:text-[var(--core-fg)]"
                    }`}
                  >
                    {sec.title}
                  </a>
                </li>
              );
            })}
          </ul>
        </aside>
      </div>
      <span role="status" className="sr-only">
        {copiedKey ? "Copied code block to clipboard." : ""}
      </span>
    </main>
  );
}
