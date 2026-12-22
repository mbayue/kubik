import {
  Component,
  useEffect,
  useRef,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { RefreshCwIcon, WifiOffIcon } from "lucide-react";
import { SentryErrorFallback } from "@/components/SentryErrorFallback";
import { Skeleton } from "@/components/ui/skeleton";
import type { RouteView } from "@/lib/navigation";
import { getConvexHttpBaseUrl } from "@/lib/runDisplay";
import { captureFrontendException } from "@/lib/sentry";
import { useConvexNetworkStatus, useDelayedFlag } from "@/lib/useStableQuery";

export interface SectionErrorBoundaryProps {
  children: ReactNode;
  resetKey?: string | number;
  title?: string;
  description?: string;
  compact?: boolean;
}

interface SectionErrorBoundaryState {
  hasError: boolean;
  message: string;
}

/** Isolate section/route render failures with a local Retry control while keeping navigation intact. */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  state: SectionErrorBoundaryState = {
    hasError: false,
    message: "",
  };

  static getDerivedStateFromError(error: Error): SectionErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || "Unexpected rendering error.",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    captureFrontendException(error, {
      componentStack: info.componentStack,
      sectionTitle: this.props.title ?? "Workspace section",
    });
  }

  componentDidUpdate(prevProps: SectionErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: "" });
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, message: "" });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = this.props.title ?? "Unable to render this section";
    const description =
      this.props.description ??
      "A runtime error interrupted this section. Navigation and unaffected panels stay interactive.";

    return (
      <section
        role="alert"
        className={`core-panel ${this.props.compact ? "p-4" : "p-6"}`}
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              className="core-panel-title"
              style={{ color: "var(--status-err)" }}
            >
              {title}
            </h2>
            <span className="font-mono text-[12px] text-[var(--core-mute)]">
              Section recovery
            </span>
          </div>
          <p className="text-sm leading-relaxed text-[var(--core-mute)]">
            {description}
          </p>
          {this.state.message && (
            <p className="font-mono text-xs text-[var(--core-mute)]">
              {this.state.message}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={this.handleRetry}
              className="core-btn-secondary min-h-11 sm:min-h-9"
            >
              <RefreshCwIcon className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Retry</span>
            </button>
            <button
              type="button"
              onClick={() => {
                window.location.reload();
              }}
              className="core-chip-btn min-h-11 sm:min-h-9"
            >
              Reload page
            </button>
          </div>
        </div>
      </section>
    );
  }
}

interface AppErrorBoundaryState {
  hasError: boolean;
}

/** Root error boundary rendering SentryErrorFallback without eagerly bundling @sentry/react. */
export class AppErrorBoundary extends Component<
  { children: ReactNode },
  AppErrorBoundaryState
> {
  state: AppErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): AppErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    captureFrontendException(error, {
      componentStack: info.componentStack,
      boundary: "root",
    });
  }

  handleReset = () => {
    this.setState({ hasError: false });
  };

  render() {
    if (this.state.hasError) {
      return <SentryErrorFallback onReset={this.handleReset} />;
    }
    return this.props.children;
  }
}

/** Fixed, zero-CLS connection status banner shown only during offline, reconnect, or slow startup states. */
export function ConnectionStatusBanner() {
  const network = useConvexNetworkStatus();
  const visible = useDelayedFlag(
    !network.isOnline || network.isReconnecting || network.isSlowConnection,
    250,
  );

  if (!visible) {
    return null;
  }

  const label = !network.isOnline
    ? "Offline mode. Live updates will resume once connected."
    : network.isReconnecting
      ? "Reconnecting to live control plane…"
      : "Slow connection detected. Waiting for live state…";

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-4 bottom-4 left-4 z-40 sm:left-auto sm:max-w-md"
    >
      <div className="core-panel flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs shadow-md">
        <div className="flex min-w-0 items-center gap-2">
          <WifiOffIcon
            className="h-4 w-4 shrink-0 text-[var(--status-warn)]"
            aria-hidden="true"
          />
          <span className="truncate font-mono text-[12px] text-[var(--core-fg)]">
            {label}
          </span>
        </div>
        <button
          type="button"
          onClick={() => {
            window.location.reload();
          }}
          className="core-chip-btn shrink-0 min-h-9 px-2.5 text-[12px]"
        >
          Reload
        </button>
      </div>
    </div>
  );
}

export interface EmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  actionDisabled?: boolean;
  className?: string;
}

/** Explicit empty-state message cleanly distinct from loading placeholders. */
export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
  actionDisabled,
  className,
}: EmptyStateProps) {
  return (
    <div className={className ?? "flex flex-col items-start gap-2.5 p-6"}>
      <p className="text-sm font-semibold text-[var(--core-fg)]">{title}</p>
      <p className="max-w-lg text-[13px] leading-relaxed text-[var(--core-mute)]">
        {description}
      </p>
      {actionLabel && onAction && (
        <button
          type="button"
          onClick={onAction}
          disabled={actionDisabled}
          className="core-btn-secondary mt-1 min-h-11 sm:min-h-9"
        >
          {actionLabel}
        </button>
      )}
    </div>
  );
}

/** Delayed subtle refresh badge rendered inside fixed panel headers without shifting layout. */
export function InlineRefreshingHint({
  active,
  label = "Updating…",
}: {
  active: boolean;
  label?: string;
}) {
  const show = useDelayedFlag(active, 180);
  if (!show) return null;
  return (
    <span
      aria-live="polite"
      className="font-mono text-[11px] font-medium text-[var(--core-mute)]"
    >
      {label}
    </span>
  );
}

/** Layout-matched fleet skeleton (auto-fill grid, any Provider count) reserving card height including the size range and fault rows. */
export function ProviderFleetSkeleton() {
  return (
    <section aria-label="Provider fleet loading" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
        <Skeleton className="h-4 w-32" />
      </div>
      <div className="-mr-px -mb-px grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))]">
        {[0, 1, 2, 3].map((slot) => (
          <div
            key={slot}
            className="flex flex-col gap-2.5 p-4 shadow-[inset_-1px_-1px_0_var(--core-line)]"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-baseline gap-2">
                <Skeleton className="h-5 w-20" />
                <Skeleton className="h-4 w-12" />
              </div>
              <Skeleton className="h-4 w-14" />
            </div>
            <div className="flex items-center justify-between">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-20" />
            </div>
            <div className="flex items-center justify-between">
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-32" />
            </div>
            <div className="mt-auto flex flex-col gap-2 border-t border-[var(--core-line)] pt-2.5">
              <Skeleton className="h-3.5 w-36" />
              <div className="flex flex-wrap gap-1.5">
                <Skeleton className="h-9 w-16 rounded-[5px]" />
                <Skeleton className="h-9 w-20 rounded-[5px]" />
                <Skeleton className="h-9 w-20 rounded-[5px]" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Layout-matched routing policy skeleton reserving compact strategy selector height. */
export function RoutingPolicySkeleton() {
  return (
    <section aria-label="Routing policy loading" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Routing policy</h2>
        <Skeleton className="h-4 w-64 max-w-full" />
      </div>
      <div className="flex flex-col gap-3.5 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton className="h-11 w-32 rounded-[5px] sm:h-9" />
          <Skeleton className="h-11 w-24 rounded-[5px] sm:h-9" />
          <Skeleton className="h-11 w-28 rounded-[5px] sm:h-9" />
        </div>
      </div>
    </section>
  );
}

/** Layout-matched Route Preview skeleton reserving header badges and 4 candidate rows. */
export function RoutePreviewSkeleton() {
  return (
    <div
      role="status"
      aria-label="Route preview loading"
      className="core-panel"
    >
      <div className="core-panel-head">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="core-panel-title">Route preview</h2>
          <Skeleton className="h-5 w-24 rounded-[5px]" />
          <Skeleton className="h-5 w-24 rounded-[5px]" />
        </div>
        <Skeleton className="h-4 w-60 max-w-full" />
      </div>
      <div className="divide-y divide-[var(--core-line)]">
        {[0, 1, 2, 3].map((idx) => (
          <div
            key={idx}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div className="flex items-center gap-2">
              <Skeleton className="h-4 w-6" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <div className="flex items-center gap-3">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-24" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** 3-line skeleton rows matching Runs / Sessions feed row dimensions. */
export function FeedListSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="max-h-[580px] divide-y divide-[var(--core-line)] overflow-hidden">
      {Array.from({ length: rows }, (_, idx) => (
        <div key={idx} className="flex flex-col gap-2 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Skeleton className="h-4 w-20" />
              <Skeleton className="h-4 w-24" />
            </div>
            <Skeleton className="h-4 w-16" />
          </div>
          <Skeleton className="h-4 w-3/4" />
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3.5 w-44" />
            <Skeleton className="h-3.5 w-16" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Inspector skeleton matching Terminal / Session inspector height and dark log viewport. */
export function InspectorPanelSkeleton() {
  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Skeleton className="h-5 w-20" />
          <Skeleton className="h-5 w-24 rounded-[5px]" />
        </div>
        <Skeleton className="h-4 w-48" />
      </div>
      <Skeleton className="h-10 w-full rounded-[6px]" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3.5 w-48" />
        <div className="flex flex-col gap-1.5 rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3.5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-4 w-28" />
          </div>
          <Skeleton className="h-3.5 w-64 max-w-full" />
        </div>
      </div>
      <div className="core-terminal">
        <div className="core-term-head">
          <Skeleton className="h-4 w-36 bg-white/15" />
          <Skeleton className="h-3.5 w-16 bg-white/15" />
        </div>
        <div className="flex min-h-56 flex-col gap-2.5 px-3.5 py-3">
          <Skeleton className="h-3.5 w-3/4 bg-white/15" />
          <Skeleton className="h-3.5 w-1/2 bg-white/15" />
          <Skeleton className="h-3.5 w-2/3 bg-white/15" />
        </div>
      </div>
    </div>
  );
}

/** Recent races horizontal strip skeleton preserving height ahead of live race hydration. */
export function RecentRacesSkeleton() {
  return (
    <section aria-label="Recent races loading" className="core-panel">
      <div className="core-panel-head">
        <h2 className="core-panel-title">Recent races</h2>
        <Skeleton className="h-4 w-24" />
      </div>
      <div className="flex gap-2.5 overflow-x-auto p-4">
        {[0, 1, 2, 3].map((slot) => (
          <div
            key={slot}
            className="flex h-[62px] w-64 shrink-0 flex-col justify-between rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3.5 py-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-3.5 w-16" />
            </div>
            <div className="flex items-center justify-between gap-2">
              <Skeleton className="h-3.5 w-32" />
              <Skeleton className="h-3.5 w-14" />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** 4-lane Race Playground skeleton matching the parallel lanes grid and dark terminals. */
export function RaceLanesSkeleton() {
  return (
    <section aria-label="Race lanes loading" className="flex flex-col gap-5">
      <div className="core-panel flex flex-col justify-between gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <div className="flex items-center gap-2.5">
          <Skeleton className="h-4 w-20" />
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-24" />
        </div>
        <Skeleton className="h-8 w-64 max-w-full rounded-[6px]" />
      </div>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((slot) => (
          <div key={slot} className="core-panel flex flex-col">
            <div className="core-panel-head">
              <Skeleton className="h-5 w-24" />
              <Skeleton className="h-4 w-16" />
            </div>
            <div className="flex flex-1 flex-col gap-3 p-4">
              <Skeleton className="h-2.5 w-full rounded-[4px]" />
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-3.5 w-16" />
                <Skeleton className="h-3.5 w-16" />
                <Skeleton className="h-3.5 w-16" />
              </div>
              <Skeleton className="h-9 w-full rounded-[6px]" />
              <div className="core-terminal flex flex-1 flex-col">
                <div className="core-term-head">
                  <Skeleton className="h-3.5 w-24 bg-white/15" />
                  <Skeleton className="h-3.5 w-14 bg-white/15" />
                </div>
                <div className="flex min-h-48 flex-col gap-2 px-3.5 py-3">
                  <Skeleton className="h-3.5 w-5/6 bg-white/15" />
                  <Skeleton className="h-3.5 w-2/3 bg-white/15" />
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/** Route-matched workspace skeleton keeping footer below fold while JS chunks stream. */
export function WorkspacePageSkeleton({ view }: { view: RouteView }) {
  if (view === "not-found") {
    return (
      <main
        id="main-content"
        tabIndex={-1}
        aria-busy="true"
        className="core-wrap core-page-shell flex flex-col gap-6 py-8 sm:py-12"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
          <div className="flex max-w-2xl flex-col gap-2.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-10 w-56" />
            <Skeleton className="h-5 w-80 max-w-full" />
          </div>
          <Skeleton className="h-14 w-64 max-w-full rounded-[8px]" />
        </div>
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <div className="flex flex-col gap-4">
            <Skeleton className="h-28 w-full rounded-[8px]" />
            <div className="flex gap-3">
              <Skeleton className="h-11 w-40 rounded-[6px]" />
              <Skeleton className="h-11 w-28 rounded-[6px]" />
            </div>
          </div>
          <div className="core-panel flex flex-col gap-3 p-4">
            <Skeleton className="h-5 w-40" />
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-12 w-full rounded-[6px]" />
            ))}
          </div>
        </div>
      </main>
    );
  }

  if (view === "docs") {
    return (
      <main
        id="main-content"
        tabIndex={-1}
        aria-busy="true"
        className="core-wrap core-page-shell flex flex-col gap-6 py-7 sm:py-9"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
          <div className="flex max-w-3xl flex-col gap-2.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-10 w-64" />
            <Skeleton className="h-5 w-96 max-w-full" />
          </div>
          <Skeleton className="h-14 w-80 max-w-full rounded-[8px]" />
        </div>
        <div className="grid grid-cols-1 items-start gap-8 md:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[240px_minmax(0,1fr)_200px]">
          <div className="hidden flex-col gap-3 md:flex">
            <Skeleton className="h-10 w-full rounded-[6px]" />
            <Skeleton className="h-4 w-24" />
            {[0, 1, 2, 3, 4].map((i) => (
              <Skeleton key={i} className="h-8 w-full rounded-[5px]" />
            ))}
          </div>
          <div className="flex max-w-[78ch] flex-col gap-6">
            <Skeleton className="h-7 w-56" />
            <Skeleton className="h-24 w-full" />
            <Skeleton className="h-48 w-full rounded-[8px]" />
            <Skeleton className="h-24 w-full" />
          </div>
          <div className="hidden flex-col gap-2 xl:flex">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-28" />
          </div>
        </div>
      </main>
    );
  }

  if (view === "routing") {
    const httpBaseUrl = getConvexHttpBaseUrl();
    return (
      <main
        id="main-content"
        tabIndex={-1}
        aria-busy="true"
        className="core-wrap core-page-shell flex flex-col gap-6 py-6 sm:py-8"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
          <div>
            <div className="core-kicker mb-2">03 / Routing &amp; SDK</div>
            <h1 className="core-workspace-h1">Routing &amp; SDK</h1>
            <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--core-mute)]">
              Manage routing policies, inspect live candidate ordering, issue
              hashed API keys, and connect external Bun or Node agents.
            </p>
          </div>
          <div className="core-panel flex flex-col gap-0.5 px-3.5 py-2.5 font-mono text-[12px] lg:shrink-0">
            <span className="text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
              HTTP endpoint
            </span>
            <strong className="font-medium break-all text-[var(--core-fg)] sm:break-normal">
              {httpBaseUrl}
            </strong>
          </div>
        </div>
        <RoutingPolicySkeleton />
        <RoutePreviewSkeleton />
        <section className="core-panel flex flex-col gap-4 p-4">
          <Skeleton className="h-5 w-32" />
          <Skeleton className="h-11 w-full rounded-[6px]" />
          <Skeleton className="h-16 w-full rounded-[6px]" />
        </section>
      </main>
    );
  }

  if (view === "race") {
    return (
      <main
        id="main-content"
        tabIndex={-1}
        aria-busy="true"
        className="core-wrap core-page-shell flex flex-col gap-6 py-6 sm:py-8"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
          <div>
            <div className="core-kicker mb-2">02 / Race playground</div>
            <h1 className="core-workspace-h1">Race Playground</h1>
            <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--core-mute)]">
              Run one workload across providers in parallel, inspect boot vs
              execution splits, and promote the winning policy.
            </p>
          </div>
          <div className="core-panel flex min-h-[42px] items-center px-3.5 py-2.5 lg:shrink-0">
            <Skeleton className="h-4 w-56 max-w-full" />
          </div>
        </div>
        <section className="core-panel">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Race configuration</h2>
            <Skeleton className="h-4 w-24" />
          </div>
          <div className="flex flex-col gap-4 p-4">
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-2">
                {[0, 1, 2, 3].map((i) => (
                  <Skeleton
                    key={i}
                    className="h-11 w-28 rounded-[5px] sm:h-9"
                  />
                ))}
              </div>
              <Skeleton className="h-5 w-64 max-w-full" />
            </div>
            <div className="flex flex-col gap-2 border-t border-[var(--core-line)] pt-3.5">
              <div className="flex items-center justify-between gap-2">
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-3.5 w-36" />
              </div>
              <div className="flex flex-wrap gap-2">
                {["w-20", "w-18", "w-22", "w-16"].map((wClass, i) => (
                  <Skeleton
                    key={i}
                    className={`h-11 ${wClass} rounded-[5px] sm:h-9`}
                  />
                ))}
              </div>
            </div>
            <Skeleton className="h-14 w-full rounded-[8px]" />
          </div>
        </section>
        <RecentRacesSkeleton />
        <RaceLanesSkeleton />
      </main>
    );
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      aria-busy="true"
      className="core-wrap core-page-shell flex flex-col gap-6 py-6 sm:py-8"
    >
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
        <div>
          <div className="core-kicker mb-2">01 / Mission control</div>
          <h1 className="core-workspace-h1">Mission Control</h1>
          <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--core-mute)]">
            Live sandbox execution, routing policy control, failover telemetry,
            and tracked sandbox leases.
          </p>
        </div>
        <div className="core-panel flex flex-col divide-y divide-[var(--core-line)] sm:flex-row sm:divide-x sm:divide-y-0 lg:shrink-0">
          <div className="flex min-h-[40px] items-center px-3.5 py-2.5">
            <Skeleton className="h-4 w-48" />
          </div>
          <div className="flex min-h-[40px] items-center px-3.5 py-2.5">
            <Skeleton className="h-4 w-56" />
          </div>
        </div>
      </div>
      <ProviderFleetSkeleton />
      <RoutingPolicySkeleton />
      <section className="core-panel flex flex-col gap-3 p-4">
        <div className="flex flex-wrap gap-2">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-9 w-28 rounded-[5px]" />
          ))}
        </div>
        <Skeleton className="h-14 w-full rounded-[8px]" />
      </section>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="core-panel lg:col-span-5">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Runs feed</h2>
            <Skeleton className="h-4 w-16" />
          </div>
          <FeedListSkeleton rows={6} />
        </div>
        <div className="core-panel lg:col-span-7">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Terminal inspector</h2>
            <Skeleton className="h-4 w-32" />
          </div>
          <InspectorPanelSkeleton />
        </div>
      </div>
    </main>
  );
}

/** Layout-matched slide-over drawer placeholder rendered while BYOK chunk loads. */
export function ByokDrawerSkeleton({ onClose }: { onClose: () => void }) {
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
    };
  }, []);

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-black/45 backdrop-blur-xs dark:bg-black/65"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-busy="true"
        aria-label="Loading Session BYOK keys drawer"
        className="relative z-10 flex h-full w-full max-w-lg flex-col border-l border-[var(--core-line)] bg-[var(--core-surface)] text-[var(--core-fg)] shadow-2xl"
      >
        <div className="core-panel-head border-b border-[var(--core-line)] px-5 py-4">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-9 w-20 rounded-[6px]" />
        </div>
        <div className="flex flex-1 flex-col gap-4 p-5">
          <Skeleton className="h-20 w-full rounded-[8px]" />
          <Skeleton className="h-6 w-48" />
          {[0, 1, 2, 3].map((idx) => (
            <div key={idx} className="flex flex-col gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-11 w-full rounded-[6px]" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
