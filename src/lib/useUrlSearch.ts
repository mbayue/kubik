import { useEffect, useRef } from "react";
import { applySearchUpdates, type SearchUpdates } from "./urlState";

/**
 * Write query param updates to the current URL. Use "push" for tab changes so
 * Back returns to the previous tab, and "replace" for selection changes so
 * picking Runs or Races does not fill the history.
 */
export function writeSearch(
  updates: SearchUpdates,
  mode: "push" | "replace",
): void {
  if (typeof window === "undefined") return;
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

/** Call `onChange` with the new `location.search` after Back or Forward. */
export function usePopStateSearch(onChange: (search: string) => void): void {
  const onChangeRef = useRef(onChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    function handlePopState() {
      onChangeRef.current(window.location.search);
    }
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);
}
