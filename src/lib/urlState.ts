/** Query param updates: a string sets the param, null removes it. */
export type SearchUpdates = Record<string, string | null>;

/** Loose shape check for ids read from the URL. Unknown ids still fall back later. */
const URL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Read an id-like query param, or null when it is missing or malformed. */
export function readIdParam(search: string, key: string): string | null {
  const value = new URLSearchParams(search).get(key)?.trim() ?? "";
  return URL_ID_PATTERN.test(value) ? value : null;
}

/**
 * Apply `updates` to a `location.search` string, keeping every other param in
 * place. Returns "" when no params are left, otherwise a string starting
 * with "?".
 */
export function applySearchUpdates(
  search: string,
  updates: SearchUpdates,
): string {
  const params = new URLSearchParams(search);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === "") {
      params.delete(key);
    } else {
      params.set(key, value);
    }
  }
  const next = params.toString();
  return next ? `?${next}` : "";
}

export type ConsoleTab = "runs" | "sessions";

export interface ConsoleUrlState {
  tab: ConsoleTab;
  runId: string | null;
  sessionId: string | null;
}

/** Mission Control state from `/console?tab=sessions&session=<id>` or `/console?run=<id>`. */
export function parseConsoleSearch(search: string): ConsoleUrlState {
  const tab =
    new URLSearchParams(search).get("tab") === "sessions" ? "sessions" : "runs";
  return {
    tab,
    runId: readIdParam(search, "run"),
    sessionId: readIdParam(search, "session"),
  };
}

/**
 * Query param updates for Mission Control. Runs is the default tab, so it is
 * left out of the URL, and only the active tab's selection is kept.
 */
export function consoleSearchUpdates(state: ConsoleUrlState): SearchUpdates {
  return state.tab === "sessions"
    ? { tab: "sessions", run: null, session: state.sessionId }
    : { tab: null, run: state.runId, session: null };
}

/** Selected Race from `/race?race=<id>`. */
export function parseRaceSearch(search: string): string | null {
  return readIdParam(search, "race");
}

export function raceSearchUpdates(raceId: string | null): SearchUpdates {
  return { race: raceId };
}

/**
 * Result of looking up a selected id with its detail query: "idle" when no
 * lookup is needed, "checking" while it runs, "found" when this visitor may
 * see the record, "missing" when it does not exist, is hidden or is malformed.
 */
export type IdLookup = "idle" | "checking" | "found" | "missing";

export interface ResolvedSelection<T extends string> {
  /** Run, Session or Race to show, or null while there is nothing to show. */
  activeId: T | null;
  /** True while the selected id is still being looked up. */
  pending: boolean;
  /** True once the selected id is known to be unusable; clear it from the URL. */
  stale: boolean;
}

/**
 * Pick the record to show from a selected id (from the URL or a click), the
 * recent feed and the detail lookup for ids missing from the feed. A selected
 * id is kept while it is in the feed or the lookup found it, so a shared link
 * to an older record still opens. An id that is missing or hidden falls back
 * to the latest feed item once the feed has loaded.
 */
export function resolveSelection<T extends string>(
  selectedId: T | null,
  feedIds: ReadonlyArray<T> | undefined,
  lookup: IdLookup,
): ResolvedSelection<T> {
  const latest = feedIds?.[0] ?? null;
  if (selectedId === null) {
    return { activeId: latest, pending: false, stale: false };
  }
  if (feedIds?.includes(selectedId) || lookup === "found") {
    return { activeId: selectedId, pending: false, stale: false };
  }
  if (lookup === "missing" && feedIds !== undefined) {
    return { activeId: latest, pending: false, stale: true };
  }
  return { activeId: null, pending: true, stale: false };
}

export type SdkTab = "runs" | "sessions";

/** Routing & SDK quickstart tab from `/routing?sdk=sessions`. Runs is the default. */
export function parseSdkTabSearch(search: string): SdkTab {
  return new URLSearchParams(search).get("sdk") === "sessions"
    ? "sessions"
    : "runs";
}

export function sdkTabSearchUpdates(tab: SdkTab): SearchUpdates {
  return { sdk: tab === "sessions" ? "sessions" : null };
}
