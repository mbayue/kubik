import {
  Component,
  useEffect,
  useRef,
  type ErrorInfo,
  type ReactNode,
} from "react";
import { RefreshCwIcon, WifiOffIcon, XIcon } from "lucide-react";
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
  /** Wrap the fallback in `<main id="main-content">` for route-level boundaries. */
  asMain?: boolean;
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

    const panel = (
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
              className="core-btn-secondary"
              data-size="sm"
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

    if (this.props.asMain) {
      return (
        <main id="main-content" tabIndex={-1} className="core-wrap py-10">
          {panel}
        </main>
      );
    }

    return panel;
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
    // The live region stays mounted (empty) so the first message is announced.
    return (
      <div
        role="status"
        aria-live="polite"
        className="pointer-events-none fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] left-4 z-40 sm:left-auto sm:max-w-md"
      />
    );
  }

  const label = !network.isOnline
    ? "Offline mode. Live updates will resume once connected."
    : network.isReconnecting
      ? "Reconnecting to live updates…"
      : "Slow connection detected. Waiting for live state…";

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed right-4 bottom-[calc(1rem+env(safe-area-inset-bottom))] left-4 z-40 sm:left-auto sm:max-w-md"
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
          className="core-btn-secondary mt-1"
          data-size="sm"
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
  // Mounted while idle (empty, out of flow) so the live region exists before
  // its text appears and the hint is announced.
  return (
    <span
      aria-live="polite"
      className={
        show
          ? "font-mono text-[11px] font-medium text-[var(--core-mute)]"
          : "sr-only"
      }
    >
      {show ? label : ""}
    </span>
  );
}

/** One height-reserved block inside the real Provider fleet panel shell. */
export function ProviderFleetSkeleton() {
  return (
    <section
      aria-busy="true"
      aria-label="Provider fleet loading"
      className="core-panel"
    >
      <div className="core-panel-head">
        <h2 className="core-panel-title">Provider fleet</h2>
      </div>
      <div className="p-4">
        <Skeleton className="h-[168px] w-full rounded-[6px] md:h-[151px]" />
      </div>
    </section>
  );
}

/** One height-reserved block inside the real Routing policy panel shell. */
export function RoutingPolicySkeleton() {
  return (
    <section
      aria-busy="true"
      aria-label="Routing policy loading"
      className="core-panel"
    >
      <div className="core-panel-head">
        <h2 className="core-panel-title">Routing policy</h2>
      </div>
      <div className="p-4">
        <Skeleton className="h-11 w-full rounded-[5px] sm:h-9" />
      </div>
    </section>
  );
}

/** One height-reserved block inside the real Route preview panel shell (4 candidate rows). */
export function RoutePreviewSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Route preview loading"
      className="core-panel"
    >
      <div className="core-panel-head">
        <h2 className="core-panel-title">Route preview</h2>
      </div>
      <div className="p-4">
        <Skeleton className="h-[131px] w-full rounded-[6px]" />
      </div>
    </div>
  );
}

/** One block reserving the Runs / Sessions feed list height for the given row count. */
export function FeedListSkeleton({ rows = 6 }: { rows?: number }) {
  // 87px per row (86px content + 1px divider), capped at the hydrated list's 580px max height, minus the 32px wrapper padding.
  const blockHeight = Math.min(580, rows * 87 - 1) - 32;
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Activity feed loading"
      className="p-4"
    >
      <Skeleton
        className="w-full rounded-[6px]"
        style={{ height: blockHeight }}
      />
    </div>
  );
}

/** One block reserving the Terminal / Session inspector height. */
export function InspectorPanelSkeleton() {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-label="Inspector loading"
      className="p-4"
    >
      <Skeleton className="h-[450px] w-full rounded-[6px]" />
    </div>
  );
}

/** One block reserving the Recent races strip height ahead of live race hydration. */
export function RecentRacesSkeleton() {
  return (
    <section
      aria-busy="true"
      aria-label="Recent races loading"
      className="core-panel"
    >
      <div className="core-panel-head">
        <h2 className="core-panel-title">Recent races</h2>
      </div>
      <div className="p-4">
        <Skeleton className="h-[62px] w-full rounded-[6px]" />
      </div>
    </section>
  );
}

/** One block for the lane toolbar plus one block per Race lane, matching the parallel lanes grid. */
export function RaceLanesSkeleton() {
  return (
    <section
      aria-busy="true"
      aria-label="Race lanes loading"
      className="flex flex-col gap-5"
    >
      <Skeleton className="h-[58px] w-full rounded-[8px]" />
      <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-4">
        {[0, 1, 2, 3].map((slot) => (
          <Skeleton key={slot} className="h-[407px] w-full rounded-[8px]" />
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
        <div className="border-b border-[var(--core-line)] pb-6">
          <Skeleton className="h-24 w-full max-w-2xl" />
        </div>
        <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <Skeleton className="h-[172px] w-full rounded-[8px]" />
          <div className="core-panel p-4">
            <Skeleton className="h-[320px] w-full rounded-[6px]" />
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
        <div className="border-b border-[var(--core-line)] pb-6">
          <Skeleton className="h-24 w-full max-w-3xl" />
        </div>
        <div className="grid grid-cols-1 items-start gap-8 md:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[240px_minmax(0,1fr)_200px]">
          <Skeleton className="hidden h-72 w-full rounded-[6px] md:block" />
          <Skeleton className="h-[484px] w-full max-w-[78ch] rounded-[8px]" />
          <Skeleton className="hidden h-16 w-full xl:block" />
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
              Set the Routing Policy, create API keys, and connect Bun or Node
              agents.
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
        <section className="core-panel p-4">
          <Skeleton className="h-40 w-full rounded-[6px]" />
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
              Run one command on 2 to 4 Providers at once and compare boot time,
              run time and cost.
            </p>
          </div>
        </div>
        <section className="core-panel">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Race configuration</h2>
          </div>
          <div className="p-4">
            <Skeleton className="h-[241px] w-full rounded-[6px] sm:h-[225px]" />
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
            Start Runs and Sessions, then watch each Attempt and Sandbox Lease.
          </p>
        </div>
        <Skeleton className="h-[82px] w-full rounded-[8px] sm:h-[42px] sm:w-[26rem] lg:shrink-0" />
      </div>
      <ProviderFleetSkeleton />
      <RoutingPolicySkeleton />
      <section className="core-panel p-4">
        <Skeleton className="h-[104px] w-full rounded-[6px]" />
      </section>
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="core-panel lg:col-span-5">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Runs feed</h2>
          </div>
          <FeedListSkeleton rows={6} />
        </div>
        <div className="core-panel lg:col-span-7">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Terminal inspector</h2>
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
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        closeButtonRef.current?.focus();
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
        aria-label="Loading Provider keys (BYOK) drawer"
        className="relative z-10 flex h-full w-full max-w-lg flex-col overscroll-contain border-l border-[var(--core-line)] bg-[var(--core-surface)] text-[var(--core-fg)] shadow-2xl"
      >
        <div className="core-panel-head border-b border-[var(--core-line)] px-5 py-4">
          <h2 className="core-panel-title">Provider keys (BYOK)</h2>
          <button
            ref={closeButtonRef}
            type="button"
            onClick={onClose}
            aria-label="Close Provider keys drawer"
            className="inline-flex h-11 w-11 items-center justify-center rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] text-[var(--core-fg)] transition-colors hover:bg-[var(--core-surface-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:h-9 sm:w-9"
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto overscroll-contain p-5">
          <Skeleton className="h-[380px] w-full rounded-[6px]" />
        </div>
      </div>
    </div>
  );
}
