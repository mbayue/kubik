import { describe, expect, it } from "vitest";
import {
  applySearchUpdates,
  consoleSearchUpdates,
  parseConsoleSearch,
  parseRaceSearch,
  parseSdkTabSearch,
  raceSearchUpdates,
  readIdParam,
  resolveSelection,
  sdkTabSearchUpdates,
} from "./urlState";

describe("readIdParam", () => {
  it("returns well-formed ids and rejects missing or malformed values", () => {
    expect(readIdParam("?run=jd7abc123", "run")).toBe("jd7abc123");
    expect(readIdParam("?run=%20jd7abc%20", "run")).toBe("jd7abc");
    expect(readIdParam("", "run")).toBeNull();
    expect(readIdParam("?run=", "run")).toBeNull();
    expect(readIdParam("?run=<script>", "run")).toBeNull();
    expect(readIdParam(`?run=${"a".repeat(129)}`, "run")).toBeNull();
  });
});

describe("applySearchUpdates", () => {
  it("sets and removes params while keeping unrelated ones", () => {
    expect(applySearchUpdates("?utm=x", { run: "abc" })).toBe("?utm=x&run=abc");
    expect(applySearchUpdates("?utm=x&run=abc", { run: null })).toBe("?utm=x");
    expect(applySearchUpdates("?run=abc", { run: null })).toBe("");
    expect(applySearchUpdates("", { tab: "sessions", session: "s1" })).toBe(
      "?tab=sessions&session=s1",
    );
    expect(applySearchUpdates("?run=old", { run: "new" })).toBe("?run=new");
  });
});

describe("Mission Control URL state", () => {
  it("parses the tab and selections with Runs as the default tab", () => {
    expect(parseConsoleSearch("")).toEqual({
      tab: "runs",
      runId: null,
      sessionId: null,
    });
    expect(parseConsoleSearch("?tab=sessions&session=s1")).toEqual({
      tab: "sessions",
      runId: null,
      sessionId: "s1",
    });
    expect(parseConsoleSearch("?run=r1")).toEqual({
      tab: "runs",
      runId: "r1",
      sessionId: null,
    });
    expect(parseConsoleSearch("?tab=bogus&run=r1").tab).toBe("runs");
  });

  it("keeps only the active tab's selection when serialising", () => {
    const state = { runId: "r1", sessionId: "s1" };
    expect(
      applySearchUpdates(
        "?tab=sessions&session=s1",
        consoleSearchUpdates({ ...state, tab: "runs" }),
      ),
    ).toBe("?run=r1");
    expect(
      applySearchUpdates(
        "?run=r1",
        consoleSearchUpdates({ ...state, tab: "sessions" }),
      ),
    ).toBe("?tab=sessions&session=s1");
    expect(
      applySearchUpdates(
        "?run=r1",
        consoleSearchUpdates({ tab: "runs", runId: null, sessionId: null }),
      ),
    ).toBe("");
  });

  it("round-trips through parse and serialise", () => {
    for (const search of [
      "",
      "?run=r1",
      "?tab=sessions",
      "?tab=sessions&session=s1",
    ]) {
      expect(
        applySearchUpdates(
          "",
          consoleSearchUpdates(parseConsoleSearch(search)),
        ),
      ).toBe(search);
    }
  });
});

describe("resolveSelection", () => {
  const feed = ["new", "mid", "old"];

  it("shows the latest item when nothing is selected", () => {
    expect(resolveSelection(null, feed, "idle")).toEqual({
      activeId: "new",
      pending: false,
      stale: false,
    });
    expect(resolveSelection(null, undefined, "idle").activeId).toBeNull();
    expect(resolveSelection(null, [], "idle").activeId).toBeNull();
  });

  it("keeps a selected id that is in the feed", () => {
    expect(resolveSelection("mid", feed, "idle")).toEqual({
      activeId: "mid",
      pending: false,
      stale: false,
    });
  });

  it("keeps an older id the detail lookup found", () => {
    expect(resolveSelection("older", feed, "found")).toEqual({
      activeId: "older",
      pending: false,
      stale: false,
    });
  });

  it("waits while the feed or the lookup is loading", () => {
    for (const lookup of ["idle", "checking"] as const) {
      expect(resolveSelection("older", feed, lookup)).toEqual({
        activeId: null,
        pending: true,
        stale: false,
      });
    }
    expect(resolveSelection("older", undefined, "missing").pending).toBe(true);
  });

  it("falls back to the latest item and marks an unknown or hidden id stale", () => {
    expect(resolveSelection("gone", feed, "missing")).toEqual({
      activeId: "new",
      pending: false,
      stale: true,
    });
    expect(resolveSelection("gone", [], "missing")).toEqual({
      activeId: null,
      pending: false,
      stale: true,
    });
    // Clearing the stale id drops only its param from the URL.
    expect(
      applySearchUpdates(
        "?run=gone&utm=x",
        consoleSearchUpdates({ tab: "runs", runId: null, sessionId: null }),
      ),
    ).toBe("?utm=x");
    expect(
      applySearchUpdates(
        "?tab=sessions&session=gone",
        consoleSearchUpdates({ tab: "sessions", runId: null, sessionId: null }),
      ),
    ).toBe("?tab=sessions");
  });
});

describe("Race and SDK tab URL state", () => {
  it("reads and writes the selected Race", () => {
    expect(parseRaceSearch("?race=k17abc")).toBe("k17abc");
    expect(parseRaceSearch("?race=")).toBeNull();
    expect(applySearchUpdates("", raceSearchUpdates("k17abc"))).toBe(
      "?race=k17abc",
    );
    expect(applySearchUpdates("?race=k17abc", raceSearchUpdates(null))).toBe(
      "",
    );
  });

  it("reads and writes the SDK quickstart tab with Runs as the default", () => {
    expect(parseSdkTabSearch("")).toBe("runs");
    expect(parseSdkTabSearch("?sdk=sessions")).toBe("sessions");
    expect(parseSdkTabSearch("?sdk=other")).toBe("runs");
    expect(applySearchUpdates("", sdkTabSearchUpdates("sessions"))).toBe(
      "?sdk=sessions",
    );
    expect(
      applySearchUpdates("?sdk=sessions", sdkTabSearchUpdates("runs")),
    ).toBe("");
  });
});
