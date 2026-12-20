// @vitest-environment node
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  EmptyState,
  ProviderFleetSkeleton,
  RaceLanesSkeleton,
  RoutePreviewSkeleton,
  RoutingPolicySkeleton,
  SectionErrorBoundary,
  WorkspacePageSkeleton,
} from "../components/AsyncStates";
import {
  deriveStableQueryState,
  stepRetainedQuerySnapshot,
  type RetainedQuerySnapshot,
} from "./useStableQuery";

describe("useStableQuery state helpers", () => {
  it("distinguishes initial loading, background refresh, settled null, and skipped states", () => {
    const emptySnapshot: RetainedQuerySnapshot<{ id: string } | null> = {
      hasValue: false,
      value: undefined,
    };

    const initialState = deriveStableQueryState(
      undefined,
      emptySnapshot,
      false,
    );
    expect(initialState).toEqual({
      data: undefined,
      isInitialLoading: true,
      isRefreshing: false,
    });

    const loadedA = stepRetainedQuerySnapshot(
      emptySnapshot,
      { id: "run-a" },
      false,
    );
    expect(deriveStableQueryState({ id: "run-a" }, loadedA, false)).toEqual({
      data: { id: "run-a" },
      isInitialLoading: false,
      isRefreshing: false,
    });

    // Argument change temporarily emits undefined: keep prior result with isRefreshing: true
    const duringArgChange = stepRetainedQuerySnapshot(
      loadedA,
      undefined,
      false,
    );
    expect(duringArgChange).toBe(loadedA);
    expect(deriveStableQueryState(undefined, duringArgChange, false)).toEqual({
      data: { id: "run-a" },
      isInitialLoading: false,
      isRefreshing: true,
    });

    // Settled null record must remain settled null, not initial loading
    const settledNull = stepRetainedQuerySnapshot(loadedA, null, false);
    expect(deriveStableQueryState(null, settledNull, false)).toEqual({
      data: null,
      isInitialLoading: false,
      isRefreshing: false,
    });

    // Switching to "skip" clears any retained snapshot cleanly
    const skipped = stepRetainedQuerySnapshot(settledNull, undefined, true);
    expect(skipped).toEqual({ hasValue: false, value: undefined });
    expect(deriveStableQueryState(undefined, skipped, true)).toEqual({
      data: undefined,
      isInitialLoading: false,
      isRefreshing: false,
    });
  });
});

describe("SectionErrorBoundary and AsyncStates", () => {
  it("catches errors, renders retry controls, and resets cleanly on retry or resetKey update", () => {
    const boundary = new SectionErrorBoundary({
      resetKey: "/console",
      title: "Inspector error",
      children: createElement("div", null, "Healthy content"),
    });
    boundary.setState = ((
      updater:
        | Partial<SectionErrorBoundary["state"]>
        | ((
            prev: SectionErrorBoundary["state"],
          ) => Partial<SectionErrorBoundary["state"]>),
    ) => {
      const next =
        typeof updater === "function" ? updater(boundary.state) : updater;
      boundary.state = { ...boundary.state, ...next };
    }) as SectionErrorBoundary["setState"];

    boundary.state = SectionErrorBoundary.getDerivedStateFromError(
      new Error("Transient query failure"),
    );

    const errorHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement,
    );
    expect(errorHtml).toContain("Inspector error");
    expect(errorHtml).toContain("Transient query failure");
    expect(errorHtml).toContain("Retry");
    expect(errorHtml).toContain("Reload page");

    boundary.handleRetry();
    expect(boundary.state.hasError).toBe(false);
    const recoveredHtml = renderToStaticMarkup(
      boundary.render() as React.ReactElement,
    );
    expect(recoveredHtml).toContain("Healthy content");

    // Verify resetKey transition also clears an active error boundary
    boundary.state = SectionErrorBoundary.getDerivedStateFromError(
      new Error("Stale route error"),
    );
    Object.defineProperty(boundary, "props", {
      value: { ...boundary.props, resetKey: "/race" },
      configurable: true,
    });
    boundary.componentDidUpdate({
      resetKey: "/console",
      title: "Inspector error",
      children: boundary.props.children,
    });
    expect(boundary.state.hasError).toBe(false);
  });

  it("renders accessible workspace skeletons and distinct empty state markup", () => {
    const markup = [
      renderToStaticMarkup(createElement(ProviderFleetSkeleton)),
      renderToStaticMarkup(createElement(RoutingPolicySkeleton)),
      renderToStaticMarkup(createElement(RoutePreviewSkeleton)),
      renderToStaticMarkup(createElement(RaceLanesSkeleton)),
      renderToStaticMarkup(
        createElement(WorkspacePageSkeleton, { view: "console" }),
      ),
      renderToStaticMarkup(
        createElement(WorkspacePageSkeleton, { view: "docs" }),
      ),
      renderToStaticMarkup(
        createElement(WorkspacePageSkeleton, { view: "not-found" }),
      ),
      renderToStaticMarkup(
        createElement(EmptyState, {
          title: "No runs yet",
          description: "Submit a command to begin.",
        }),
      ),
    ].join("\n");

    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain("core-page-shell");
    expect(markup).toContain("No runs yet");
    expect(markup).not.toContain("\u2014");
  });
});
