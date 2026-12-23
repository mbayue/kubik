import { useEffect, useRef, useState } from "react";
import { parsePathToView, type AppView } from "./navigation";
import { applySearchUpdates, type SearchUpdates } from "./urlState";

/** True while the browser URL belongs to `view`. */
function isOnView(view: AppView): boolean {
  return (
    typeof window !== "undefined" &&
    parsePathToView(window.location.pathname) === view
  );
}

/**
 * Write query param updates to the current URL while it still belongs to
 * `view` (a view that is leaving during a route change must not touch the
 * next page's URL). Use "push" for tab changes so Back returns to the
 * previous tab, and "replace" for selection changes so picking Runs or Races
 * does not fill the history.
 */
export function writeSearch(
  view: AppView,
  updates: SearchUpdates,
  mode: "push" | "replace",
): void {
  if (!isOnView(view)) return;
  const { pathname, search, hash } = window.location;
  const nextSearch = applySearchUpdates(search, updates);
  if (nextSearch === search) return;
  const url = `${pathname}${nextSearch}${hash}`;
  if (mode === "push") {
    window.history.pushState(null, "", url);
  } else {
    window.history.replaceState(window.history.state, "", url);
  }
}

/** Initial `location.search`, read once on mount. */
export function readInitialSearch(): string {
  return typeof window === "undefined" ? "" : window.location.search;
}

/**
 * Call `onChange` with the new `location.search` after Back or Forward, while
 * the URL belongs to `view`.
 */
export function usePopStateSearch(
  view: AppView,
  onChange: (search: string) => void,
): void {
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    function handlePopState() {
      if (!isOnView(view)) return;
      onChangeRef.current(window.location.search);
    }
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [view]);
}

/**
 * Tab state mirrored in the URL. The tab starts from the URL, follows Back
 * and Forward, and `selectTab` pushes a history entry built by `toUpdates`.
 * `setTab` changes the tab without writing the URL, for callers that write
 * it themselves.
 */
export function useUrlTab<T>(
  view: AppView,
  parse: (search: string) => T,
  toUpdates: (tab: T) => SearchUpdates,
) {
  const [tab, setTab] = useState<T>(() => parse(readInitialSearch()));

  usePopStateSearch(view, (search) => {
    setTab(parse(search));
  });

  function selectTab(next: T) {
    if (Object.is(next, tab)) return;
    writeSearch(view, toUpdates(next), "push");
    setTab(next);
  }

  return { tab, selectTab, setTab };
}
