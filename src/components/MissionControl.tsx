import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { handleTabListKeyDown } from "@/lib/keyboard";
import { PlayIcon } from "lucide-react";
import { useAction, useConvex, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  EmptyState,
  FeedListSkeleton,
  InlineRefreshingHint,
  InspectorPanelSkeleton,
  SectionErrorBoundary,
} from "@/components/AsyncStates";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type ByokProviderId,
  getActiveByokProviders,
  type SessionByokCredentials,
} from "@/lib/byok";
import { PROVIDER_BYOK_SPECS } from "@kubik-dev/sdk/byok";
import { formatMs, formatNumber, formatSeconds } from "@/lib/numberFormat";
import { useOwnerSecret } from "@/lib/owner";
import {
  formatPolicyLabel,
  formatProviderName,
  formatRunProviderLabel,
} from "@/lib/routingLabels";
import {
  formatCountdownMs,
  formatFailureClassLabel,
  formatSessionLeaseLabel,
  formatSessionSandboxRef,
  formatSessionStatusLabel,
  formatSessionCostLabel,
  formatSessionCostTitle,
  formatSessionTtlLabel,
  formatUsd,
  hasEligibleByokExecution,
  isActiveRunStatus,
  isActiveSessionStatus,
  isSignedOnlyPreviewProvider,
  leaseStatusColor,
  runStatusColor,
  sessionStatusColor,
} from "@/lib/runDisplay";
import {
  buildRunSizeItems,
  buildSharedSizeItems,
  formatSubmitError,
  resolveSizeChoice,
  sizeArgs,
  type SizeChoice,
} from "@/lib/sandboxSizes";
import { formatExactTime, formatRelativeTime } from "@/lib/timeDisplay";
import {
  readInitialSearch,
  usePopStateSearch,
  useUrlTab,
  writeSearch,
} from "@/lib/urlHistory";
import {
  consoleSearchUpdates,
  parseConsoleSearch,
  resolveSelection,
} from "@/lib/urlState";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { useIdLookup } from "@/lib/useIdLookup";
import { useStableQuery } from "@/lib/useStableQuery";
import type { ProviderId } from "../../packages/sdk/src/providers/adapter";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import { ProviderFlag } from "./ProviderFlag";
import { KillButton } from "./KillButton";
import { LogPane } from "./LogPane";
import { ProviderFleetStrip } from "./ProviderFleetStrip";
import { QuickRunBar, type ProviderSelection } from "./QuickRunBar";
import { RoutingPolicyBar } from "./RoutingPolicyBar";
import { RunExplanationButton, RunExplanationCard } from "./RunExplanation";
import { SandboxSizeSelect } from "./SandboxSizeSelect";
import { PageBand } from "@/components/PageBand";

export interface MissionControlProps {
  byokCredentials: SessionByokCredentials;
  onOpenByok: () => void;
}

type SessionPreview = FunctionReturnType<
  typeof api.sessionRunner.getSessionPreviewUrl
>;
type PreviewAccessMode = "auto" | SessionPreview["access"];

const LEASE_LABELS = {
  active: "Active leases",
  released: "Released",
  killed: "Killed",
  reaped: "Reaped",
} as const;

function joinMeta(parts: ReadonlyArray<string | false | null | undefined>) {
  return parts.filter(Boolean).join(", ");
}

function PreviewUrlResult({ preview }: { preview: SessionPreview }) {
  const nowMs = useSyncExternalStore(subscribeSecondTick, getSecondTickNow);
  const expired = preview.expiresAt !== null && nowMs >= preview.expiresAt;
  const { copy, copiedKey, copyError } = useCopyFeedback({
    errorMessage:
      "Clipboard access unavailable. Copy the address from the preview link's menu.",
  });
  const expiryText =
    preview.expiresAt === null ? null : formatExactTime(preview.expiresAt);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      {expired ? (
        <span role="status" className="text-sm text-[var(--core-mute)]">
          Preview URL expired
        </span>
      ) : (
        <a
          className="inline-flex min-h-11 min-w-0 items-center break-all text-sm font-medium text-[var(--core-accent)] underline underline-offset-4 sm:min-h-9"
          href={preview.url}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open preview on port {preview.port}
        </a>
      )}
      {preview.access === "public" ? (
        <Badge variant="outline">Public</Badge>
      ) : (
        <span className="text-[13px] text-[var(--core-mute)]">
          {preview.access}
        </span>
      )}
      <span className="text-[13px] text-[var(--core-mute)]">
        {preview.expiresAt === null ? (
          "Session lifetime"
        ) : expired ? (
          `Expired ${expiryText}`
        ) : (
          <>
            <span className="sr-only">Preview URL expires at {expiryText}</span>
            <time
              aria-hidden="true"
              dateTime={new Date(preview.expiresAt).toISOString()}
            >
              Expires {expiryText}
            </time>
          </>
        )}
      </span>
      <button
        className="core-btn-secondary"
        data-size="sm"
        type="button"
        disabled={expired}
        onClick={() => void copy("preview", preview.url)}
      >
        {copiedKey ? "Copied" : "Copy URL"}
      </button>
      <span role="status" className="sr-only">
        {copiedKey ? "Copied preview URL to clipboard." : ""}
      </span>
      {copyError && (
        <p role="status" className="basis-full text-sm">
          {copyError}
        </p>
      )}
    </div>
  );
}

/** Only Providers that expose guest ports can hand out preview URLs. */
function providerOffersPreviews(
  providerId: ProviderId,
): providerId is ByokProviderId {
  return (
    PROVIDER_BYOK_SPECS.some((spec) => spec.providerId === providerId) &&
    (PROVIDER_CATALOG_BY_ID.get(providerId)?.capabilities.includes("ports") ??
      false)
  );
}

function SessionPreviewControl({
  sessionId,
  provider,
  ownerSecret,
  credentials,
}: {
  sessionId: Id<"sessions">;
  provider: ByokProviderId;
  ownerSecret: string;
  credentials?: SessionByokCredentials;
}) {
  const getPreview = useAction(api.sessionRunner.getSessionPreviewUrl);
  const [port, setPort] = useState("3000");
  const [access, setAccess] = useState<PreviewAccessMode>("auto");
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<SessionPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const missingByok =
    credentials !== undefined &&
    !getActiveByokProviders(credentials).includes(provider);

  async function requestPreview() {
    const portNumber = Number(port);
    if (
      pending ||
      missingByok ||
      !Number.isInteger(portNumber) ||
      portNumber < 1 ||
      portNumber > 65535
    )
      return;
    setPending(true);
    setPreview(null);
    setError(null);
    try {
      const result = await getPreview({
        sessionId,
        ownerSecret,
        port: portNumber,
        access,
        ...(credentials ? { credentials } : {}),
      });
      if (
        !URL.canParse(result.url) ||
        new URL(result.url).protocol !== "https:"
      ) {
        setError("The Provider did not return an HTTPS preview URL.");
        return;
      }
      setPreview(result);
    } catch (error) {
      const data: unknown = error instanceof ConvexError ? error.data : null;
      setError(
        typeof data === "object" &&
          data !== null &&
          "message" in data &&
          typeof data.message === "string"
          ? data.message
          : "Could not get a preview URL.",
      );
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="flex min-w-0 flex-col gap-2 border-t border-[var(--core-line)] pt-3">
      <h3 className="text-sm font-semibold">Preview URL</h3>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void requestPreview();
        }}
      >
        <label className="grid w-24 gap-1 text-[13px] font-medium">
          Port
          <Input
            className="h-11 tabular-nums sm:h-9"
            name="previewPort"
            type="number"
            inputMode="numeric"
            placeholder="3000…"
            autoComplete="off"
            min={1}
            max={65535}
            step={1}
            required
            value={port}
            disabled={pending}
            onChange={(event) => {
              setPort(event.currentTarget.value);
              setPreview(null);
              setError(null);
            }}
          />
        </label>
        <label className="grid gap-1 text-[13px] font-medium">
          Access
          <select
            name="previewAccess"
            className="h-11 rounded-[4px] border-[1.5px] border-[var(--core-line-strong)] bg-[var(--core-paper)] px-2.5 text-sm text-[var(--core-fg)] focus-visible:outline-2 focus-visible:outline-ring sm:h-9"
            value={access}
            disabled={pending}
            onChange={(event) => {
              setAccess(event.currentTarget.value as PreviewAccessMode);
              setPreview(null);
              setError(null);
            }}
          >
            <option value="auto">Auto</option>
            <option value="signed">Signed</option>
            <option
              value="public"
              disabled={isSignedOnlyPreviewProvider(provider)}
            >
              Public
            </option>
          </select>
        </label>
        <button
          className="core-btn-secondary"
          data-size="sm"
          type="submit"
          disabled={pending || missingByok}
        >
          {pending ? "Getting preview URL…" : "Get preview URL"}
        </button>
      </form>
      {missingByok && (
        <p className="text-[13px] text-[var(--core-mute)]">
          Load your {formatProviderName(provider)} credentials in BYOK to get a
          preview URL.
        </p>
      )}
      {access === "public" && provider === "daytona" && (
        <p className="text-[13px] text-[var(--core-mute)]">
          Public access makes the entire Daytona sandbox public.
        </p>
      )}
      {access === "auto" &&
        (provider === "boxd" ||
          provider === "luxor" ||
          provider === "vercel" ||
          provider === "sprites" ||
          provider === "archil") && (
          <p className="text-[13px] text-[var(--core-mute)]">
            Auto uses public access on {formatProviderName(provider)}.
          </p>
        )}
      {isSignedOnlyPreviewProvider(provider) && (
        <p className="text-[13px] text-[var(--core-mute)]">
          {formatProviderName(provider)} Preview URLs use signed access.
        </p>
      )}
      {access === "signed" &&
        (provider === "vercel" ||
          provider === "sprites" ||
          provider === "archil") && (
          <p className="text-[13px] text-[var(--core-mute)]">
            {formatProviderName(provider)} preview URLs are public only.
          </p>
        )}
      {error && (
        <p role="alert" className="text-sm text-[var(--status-err)]">
          {error}
        </p>
      )}
      {preview && <PreviewUrlResult preview={preview} />}
    </section>
  );
}

const secondTickListeners = new Set<() => void>();
let secondTickTimer: number | null = null;
let secondTickNow = Date.now();

function getSecondTickNow(): number {
  return secondTickNow;
}

function subscribeSecondTick(listener: () => void): () => void {
  secondTickListeners.add(listener);
  if (secondTickTimer === null) {
    secondTickNow = Date.now();
    secondTickTimer = window.setInterval(() => {
      secondTickNow = Date.now();
      for (const fn of secondTickListeners) {
        fn();
      }
    }, 1000);
  }
  return () => {
    secondTickListeners.delete(listener);
    if (secondTickListeners.size === 0 && secondTickTimer !== null) {
      window.clearInterval(secondTickTimer);
      secondTickTimer = null;
    }
  };
}

/** Leaf 1 Hz countdown component so ticking active leases only re-renders tiny text spans. */
function SessionCountdown({
  deadlineAt,
  prefix,
}: {
  deadlineAt: number;
  prefix: string;
}) {
  const [nowMs, setNowMs] = useState(() =>
    secondTickListeners.size > 0 ? secondTickNow : Date.now(),
  );

  useEffect(() => {
    return subscribeSecondTick(() => {
      setNowMs(secondTickNow);
    });
  }, []);

  return (
    <>
      {prefix}
      {formatCountdownMs(deadlineAt - nowMs)}
    </>
  );
}

const minuteTickListeners = new Set<() => void>();
let minuteTickTimer: number | null = null;
let minuteTickNow = Date.now();

function subscribeMinuteTick(listener: () => void): () => void {
  minuteTickListeners.add(listener);
  if (minuteTickTimer === null) {
    minuteTickNow = Date.now();
    minuteTickTimer = window.setInterval(() => {
      minuteTickNow = Date.now();
      for (const fn of minuteTickListeners) {
        fn();
      }
    }, 60_000);
  }
  return () => {
    minuteTickListeners.delete(listener);
    if (minuteTickListeners.size === 0 && minuteTickTimer !== null) {
      window.clearInterval(minuteTickTimer);
      minuteTickTimer = null;
    }
  };
}

function getMinuteTickNow(): number {
  return minuteTickNow;
}

/** Leaf relative start time on a shared 1-minute tick, with the exact local time on hover. */
function StartedAt({ at }: { at: number }) {
  const nowMs = useSyncExternalStore(subscribeMinuteTick, getMinuteTickNow);
  return (
    <time dateTime={new Date(at).toISOString()} title={formatExactTime(at)}>
      {formatRelativeTime(at, nowMs)}
    </time>
  );
}

/** Focus target after a Kill: the selected feed row, else the tab. */
function selectedRowOr(
  feed: HTMLElement | null,
  tab: HTMLElement | null,
): HTMLElement | null {
  return feed?.querySelector<HTMLElement>('button[aria-pressed="true"]') ?? tab;
}

export function MissionControl({
  byokCredentials,
  onOpenByok,
}: MissionControlProps) {
  const ownerSecret = useOwnerSecret();
  const [todayKey] = useState(() => new Date().toISOString().slice(0, 10));
  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  const providers = useQuery(api.providers.listProviders, { ownerSecret });
  const {
    data: runs,
    isInitialLoading: runsLoading,
    isRefreshing: runsRefreshing,
  } = useStableQuery(api.runs.listRuns, { limit: 25, ownerSecret });
  const {
    data: sessions,
    isInitialLoading: sessionsLoading,
    isRefreshing: sessionsRefreshing,
  } = useStableQuery(api.sessions.listSessions, {
    limit: 25,
    ownerSecret,
  });
  const leaseSummary = useQuery(api.runs.getLeaseSummary);
  const explanationsEnabled = useQuery(
    api.explanations.isRunExplanationEnabled,
    {},
  );
  const routingPolicy = useQuery(api.routing.getRoutingPolicy, { ownerSecret });
  const budgetStatus = useQuery(api.guardrails.getBudgetStatus, {
    dayKey: todayKey,
  });
  const sessionBudgetStatus = useQuery(api.guardrails.getSessionBudgetStatus, {
    dayKey: todayKey,
  });

  const [selectedTarget, setSelectedTarget] =
    useState<ProviderSelection>("auto");
  const [chosenRunSize, setChosenRunSize] = useState<SizeChoice>("default");
  const hasLocal = providers?.some((provider) => provider.kind === "local");
  const runSize = resolveSizeChoice(
    chosenRunSize,
    buildRunSizeItems(byokProviders.length > 0, hasLocal),
  );
  const { data: routePreview, isRefreshing: routePreviewRefreshing } =
    useStableQuery(api.routing.getRoutePreview, {
      pinnedProvider: selectedTarget === "auto" ? null : selectedTarget,
      ...sizeArgs(runSize),
      byokProviders,
      dayKey: todayKey,
      ownerSecret,
    });

  const submitRun = useMutation(api.runs.submitRun);
  const executeRunWithByok = useAction(api.byok.executeRunWithByok);
  const killRun = useMutation(api.runs.killRun);
  const killSession = useMutation(api.sessions.killSession);
  const launchDemoSession = useMutation(api.sessions.launchDemoSession);
  const updateRoutingPolicy = useMutation(api.routing.updateRoutingPolicy);
  const toggleProviderFault = useMutation(api.providers.toggleProviderFault);

  const [initialUrlState] = useState(() =>
    parseConsoleSearch(readInitialSearch()),
  );
  const [manualRunId, setManualRunId] = useState<Id<"runs"> | null>(
    initialUrlState.runId as Id<"runs"> | null,
  );
  const [manualSessionId, setManualSessionId] = useState<Id<"sessions"> | null>(
    initialUrlState.sessionId as Id<"sessions"> | null,
  );
  // Tab clicks push a history entry so Back returns to the previous tab.
  const {
    tab: inspectorMode,
    selectTab: selectInspectorMode,
    setTab: setInspectorMode,
  } = useUrlTab(
    "console",
    (search) => parseConsoleSearch(search).tab,
    (tab) =>
      consoleSearchUpdates({
        tab,
        runId: manualRunId,
        sessionId: manualSessionId,
      }),
  );
  const [killingRunId, setKillingRunId] = useState<Id<"runs"> | null>(null);
  const [killingSessionId, setKillingSessionId] =
    useState<Id<"sessions"> | null>(null);
  const [launchingDemoSession, setLaunchingDemoSession] = useState(false);
  const [demoSessionSize, setDemoSessionSize] = useState<SizeChoice>("default");
  const demoSessionSizeItems = hasLocal
    ? buildRunSizeItems(false, true)
    : buildSharedSizeItems();
  const [killError, setKillError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const inspectorId = useId();
  const inactiveMode = inspectorMode === "runs" ? "sessions" : "runs";
  const runsTabRef = useRef<HTMLButtonElement | null>(null);
  const sessionsTabRef = useRef<HTMLButtonElement | null>(null);
  const runsFeedRef = useRef<HTMLDivElement | null>(null);
  const sessionsFeedRef = useRef<HTMLDivElement | null>(null);

  // Mirror the tab and the picked Run or Session in the URL. Picking a row
  // replaces the history entry; tab clicks push one in selectInspectorMode.
  useEffect(() => {
    writeSearch(
      "console",
      consoleSearchUpdates({
        tab: inspectorMode,
        runId: manualRunId,
        sessionId: manualSessionId,
      }),
      "replace",
    );
  }, [inspectorMode, manualRunId, manualSessionId]);

  usePopStateSearch("console", (search) => {
    const next = parseConsoleSearch(search);
    setManualRunId(next.runId as Id<"runs"> | null);
    setManualSessionId(next.sessionId as Id<"sessions"> | null);
  });

  // A selected id that is not in the 25-item feed (an older shared link, or a
  // Run that scrolled out) is checked once with its detail query.
  const convex = useConvex();
  const runFeedIds = useMemo(() => runs?.map((run) => run._id), [runs]);
  const sessionFeedIds = useMemo(
    () => sessions?.map((sess) => sess._id),
    [sessions],
  );
  const runLookup = useIdLookup(
    manualRunId,
    inspectorMode === "runs" &&
      manualRunId !== null &&
      runFeedIds !== undefined &&
      !runFeedIds.includes(manualRunId),
    (id) =>
      convex.query(api.runs.getRunDetail, {
        runId: id as Id<"runs">,
        ownerSecret,
      }),
  );
  const sessionLookup = useIdLookup(
    manualSessionId,
    inspectorMode === "sessions" &&
      manualSessionId !== null &&
      sessionFeedIds !== undefined &&
      !sessionFeedIds.includes(manualSessionId),
    (id) =>
      convex.query(api.sessions.getSessionDetail, {
        sessionId: id as Id<"sessions">,
        ownerSecret,
      }),
  );
  const runSelection = resolveSelection(manualRunId, runFeedIds, runLookup);
  const sessionSelection = resolveSelection(
    manualSessionId,
    sessionFeedIds,
    sessionLookup,
  );
  // Unknown or hidden ids fall back to the latest item, and the URL effect
  // above drops the stale param with replace.
  if (runSelection.stale) setManualRunId(null);
  if (sessionSelection.stale) setManualSessionId(null);
  const activeRunId = runSelection.activeId;
  const activeSessionId = sessionSelection.activeId;

  const {
    data: runDetail,
    isInitialLoading: runDetailLoading,
    isRefreshing: runDetailRefreshing,
  } = useStableQuery(
    api.runs.getRunDetail,
    inspectorMode === "runs" && activeRunId
      ? { runId: activeRunId, ownerSecret }
      : "skip",
  );

  const {
    data: sessionDetail,
    isInitialLoading: sessionDetailLoading,
    isRefreshing: sessionDetailRefreshing,
  } = useStableQuery(
    api.sessions.getSessionDetail,
    inspectorMode === "sessions" && activeSessionId
      ? { sessionId: activeSessionId, ownerSecret }
      : "skip",
  );

  async function handleKillRun(runId: Id<"runs">) {
    setKillingRunId(runId);
    setKillError(null);
    try {
      await killRun({ runId, ownerSecret });
    } catch (error) {
      setKillError(
        error instanceof Error ? error.message : "Failed to kill run.",
      );
    } finally {
      setKillingRunId(null);
    }
  }

  async function handleKillSession(sessionId: Id<"sessions">) {
    setKillingSessionId(sessionId);
    setSessionError(null);
    try {
      await killSession({ sessionId, ownerSecret });
    } catch (error) {
      setSessionError(
        error instanceof Error ? error.message : "Failed to kill session.",
      );
    } finally {
      setKillingSessionId(null);
    }
  }

  async function handleLaunchDemoSession() {
    setLaunchingDemoSession(true);
    setSessionError(null);
    try {
      const id = await launchDemoSession({
        ownerSecret,
        ...sizeArgs(demoSessionSize),
      });
      setManualSessionId(id);
    } catch (error) {
      setSessionError(
        formatSubmitError(error, "Failed to start demo session."),
      );
    } finally {
      setLaunchingDemoSession(false);
    }
  }

  const budgetPct =
    budgetStatus && budgetStatus.capUsd > 0
      ? Math.min(100, (budgetStatus.spentUsd / budgetStatus.capUsd) * 100)
      : 0;
  const feedMaxMs = Math.max(
    1,
    ...(runs ?? []).map((run) => run.bootMs + run.execMs),
  );
  const runAttemptCount = runDetail?.attempts.length ?? 0;

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 pb-10"
    >
      <PageBand>
        <div>
          <h1 className="core-workspace-h1">Mission Control</h1>
          <p className="mt-2 max-w-[60ch] text-[17px] text-[var(--core-mute)]">
            Start Runs and Sessions, then watch each Attempt and Sandbox Lease.
          </p>
        </div>

        <div
          role="region"
          aria-label="Budget and sandbox lease ledger"
          className="flex flex-wrap items-end gap-x-8 gap-y-4 tabular-nums"
        >
          {budgetStatus ? (
            <div
              role="group"
              aria-label="Shared-key spend today"
              className="w-52"
            >
              <span className="core-label">Shared-key spend today</span>
              <span
                className="block font-display text-[25px] leading-tight tracking-[-0.02em]"
                style={{
                  color: budgetStatus.tripped ? "var(--status-err)" : undefined,
                }}
              >
                {formatUsd(budgetStatus.spentUsd, 2)}{" "}
                <span className="text-[15px] font-semibold tracking-normal text-[var(--core-mute)]">
                  of{" "}
                  {budgetStatus.capUsd === 0
                    ? "Unlimited"
                    : formatUsd(budgetStatus.capUsd, 2)}
                </span>
              </span>
              {budgetStatus.capUsd > 0 && (
                <div
                  role="progressbar"
                  aria-label="Shared-key spend today usage"
                  aria-valuemin={0}
                  aria-valuemax={budgetStatus.capUsd}
                  aria-valuenow={budgetStatus.spentUsd}
                  className="mt-1.5 h-1.5 overflow-hidden rounded-[2px] bg-[color-mix(in_srgb,var(--core-fg)_16%,transparent)]"
                >
                  <div
                    className="h-full origin-left transition-transform duration-300"
                    style={{
                      transform: `scaleX(${Math.max(0, Math.min(1, budgetPct / 100))})`,
                      backgroundColor: budgetStatus.tripped
                        ? "var(--status-err)"
                        : budgetPct >= 75
                          ? "var(--status-warn)"
                          : "var(--core-fg)",
                    }}
                  />
                </div>
              )}
            </div>
          ) : (
            <Skeleton className="h-14 w-52" />
          )}

          {leaseSummary ? (
            <dl
              aria-label="Sandbox leases"
              className="flex flex-wrap gap-x-6 gap-y-3 [&_dd]:font-display [&_dd]:text-[25px] [&_dd]:leading-tight [&_dd]:tracking-[-0.02em]"
            >
              {(["active", "released", "killed", "reaped"] as const).map(
                (key) => (
                  <div key={key}>
                    <dt className="core-label">{LEASE_LABELS[key]}</dt>
                    <dd>{formatNumber(leaseSummary[key])}</dd>
                  </div>
                ),
              )}
            </dl>
          ) : (
            <Skeleton className="h-14 w-72" />
          )}
        </div>
      </PageBand>

      {budgetStatus?.tripped && (
        <Alert variant="destructive">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>
              Daily shared-key spend cap reached (
              {formatUsd(budgetStatus.capUsd, 2)}/day). Your own Provider keys
              (BYOK) still work.
            </span>
            <button
              type="button"
              className="core-btn-secondary shrink-0"
              onClick={onOpenByok}
            >
              Provider keys (BYOK)
            </button>
          </AlertDescription>
        </Alert>
      )}

      <QuickRunBar
        providers={providers}
        activePolicyStrategy={routingPolicy?.strategy}
        selectedTarget={selectedTarget}
        onSelectTarget={setSelectedTarget}
        selectedSize={runSize}
        onSelectSize={setChosenRunSize}
        routePreview={routePreview}
        isPreviewRefreshing={routePreviewRefreshing}
        byokProviders={byokProviders}
        budgetTripped={budgetStatus?.tripped}
        onSubmitRun={async (args) => {
          const explicitProvider = args.providerId ?? null;
          const isByok = hasEligibleByokExecution(
            explicitProvider ?? routePreview?.providerId ?? null,
            routePreview?.candidates.map((candidate) => candidate.providerId),
            byokProviders,
          );
          if (isByok) {
            setManualRunId(null);
          }
          setInspectorMode("runs");
          setKillError(null);
          const id = isByok
            ? await executeRunWithByok({
                command: args.command,
                runtime: args.runtime,
                providerId: explicitProvider,
                ...sizeArgs(runSize),
                ownerSecret,
                credentials: byokCredentials,
              })
            : await submitRun({
                ...args,
                ...sizeArgs(runSize),
                ownerSecret,
              });
          setManualRunId(id);
        }}
      />

      <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="flex min-w-0 flex-col gap-4">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 sm:min-h-10">
            <div
              className="core-segment"
              role="tablist"
              onKeyDown={handleTabListKeyDown}
              aria-label="Inspect runs or sessions"
            >
              <button
                ref={runsTabRef}
                type="button"
                role="tab"
                id={inspectorId + "-tab-runs"}
                aria-controls={inspectorId + "-panel-runs"}
                aria-selected={inspectorMode === "runs"}
                tabIndex={inspectorMode === "runs" ? 0 : -1}
                onClick={() => selectInspectorMode("runs")}
              >
                Runs ({runs ? runs.length : "…"})
              </button>
              <button
                ref={sessionsTabRef}
                type="button"
                role="tab"
                id={inspectorId + "-tab-sessions"}
                aria-controls={inspectorId + "-panel-sessions"}
                aria-selected={inspectorMode === "sessions"}
                tabIndex={inspectorMode === "sessions" ? 0 : -1}
                onClick={() => selectInspectorMode("sessions")}
              >
                Sessions ({sessions ? sessions.length : "…"})
              </button>
            </div>

            {inspectorMode === "sessions" && (
              <div className="flex flex-wrap items-center gap-3">
                {sessionBudgetStatus && (
                  <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                    Session spend today:{" "}
                    {formatUsd(sessionBudgetStatus.spentUsd, 4)} /{" "}
                    {sessionBudgetStatus.capUsd === 0
                      ? "Unlimited"
                      : formatUsd(sessionBudgetStatus.capUsd, 2)}
                  </span>
                )}
                <div className="w-full sm:w-52">
                  <SandboxSizeSelect
                    items={demoSessionSizeItems}
                    value={demoSessionSize}
                    onValueChange={setDemoSessionSize}
                    ariaLabel="Select demo Session size"
                    disabled={launchingDemoSession}
                  />
                </div>
                <button
                  type="button"
                  className="core-btn-secondary"
                  data-size="sm"
                  disabled={launchingDemoSession}
                  aria-busy={launchingDemoSession}
                  onClick={() => {
                    void handleLaunchDemoSession();
                  }}
                >
                  <PlayIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>
                    {launchingDemoSession
                      ? "Starting…"
                      : "Start 2-minute demo session"}
                  </span>
                </button>
              </div>
            )}
          </div>

          <div
            role="tabpanel"
            id={inspectorId + "-panel-" + inactiveMode}
            aria-labelledby={inspectorId + "-tab-" + inactiveMode}
            hidden
          />
          <SectionErrorBoundary
            resetKey={inspectorMode}
            title="Inspector failed to load"
          >
            {inspectorMode === "runs" ? (
              <section
                role="tabpanel"
                id={inspectorId + "-panel-runs"}
                aria-labelledby={inspectorId + "-tab-runs"}
                tabIndex={0}
                className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12"
              >
                <div className="core-panel flex flex-col lg:col-span-5">
                  <div className="core-panel-head">
                    <div className="flex items-center gap-2">
                      <h2 className="core-panel-title">Runs</h2>
                      <InlineRefreshingHint active={runsRefreshing} />
                    </div>
                    <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                      {runs ? `${runs.length} recent` : "Loading…"}
                    </span>
                  </div>

                  {runs === undefined ? (
                    <FeedListSkeleton rows={6} />
                  ) : runs.length === 0 ? (
                    <EmptyState
                      title="No runs yet"
                      description="Pick a command above and select Run. Its output streams here."
                    />
                  ) : (
                    <div
                      ref={runsFeedRef}
                      className="max-h-[760px] xl:max-h-[1130px] overflow-y-auto overscroll-contain"
                    >
                      {runs.map((run) => {
                        const selected = activeRunId === run._id;
                        return (
                          <button
                            key={run._id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setManualRunId(run._id);
                              setKillError(null);
                            }}
                            className={`flex min-h-11 w-full shrink-0 cursor-pointer items-start gap-3 px-5 py-3.5 text-left transition-colors focus-visible:outline-offset-[-2px] ${
                              selected
                                ? "bg-[var(--core-selected)]"
                                : "hover:bg-[var(--core-selected)]"
                            }`}
                          >
                            <ProviderFlag
                              providerId={
                                run.selectedProvider ?? run.pinnedProvider
                              }
                            />
                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <span className="flex items-baseline justify-between gap-2">
                                <span className="truncate text-[15px] leading-tight font-semibold">
                                  {formatRunProviderLabel(
                                    run.selectedProvider ?? run.pinnedProvider,
                                  )}
                                </span>
                                <span
                                  className="shrink-0 text-[14px] leading-tight font-semibold capitalize"
                                  style={{ color: runStatusColor(run.status) }}
                                >
                                  {run.status.replace("_", " ")}
                                </span>
                              </span>
                              <span
                                translate="no"
                                className="truncate font-mono text-[13px]"
                              >
                                {run.command}
                              </span>
                              <span
                                aria-hidden="true"
                                className="time-bar my-0.5"
                              >
                                <span
                                  className="time-boot"
                                  style={{
                                    width: `${(run.bootMs / feedMaxMs) * 100}%`,
                                  }}
                                />
                                <span
                                  className="time-exec"
                                  style={{
                                    width: `${(run.execMs / feedMaxMs) * 100}%`,
                                  }}
                                />
                              </span>
                              <span className="flex flex-wrap justify-between gap-x-3 text-[13px] leading-tight tabular-nums text-[var(--core-mute)]">
                                <span>
                                  {formatMs(run.bootMs + run.execMs)} (boot{" "}
                                  {formatMs(run.bootMs)}),{" "}
                                  {formatUsd(run.costUsd)}
                                </span>
                                <StartedAt at={run.createdAt} />
                              </span>
                              <span className="text-[13px] leading-tight text-[var(--core-mute)]">
                                {joinMeta([
                                  formatPolicyLabel(run.policyUsed),
                                  run.source === "sdk" && "SDK",
                                  run.isByok && "Your key",
                                  run.visibility === "private" && "Private",
                                ])}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="core-panel flex flex-col lg:sticky lg:top-20 lg:col-span-7">
                  <div className="core-panel-head">
                    <div className="flex items-center gap-2">
                      <h2 className="core-panel-title">Run details</h2>
                      <InlineRefreshingHint active={runDetailRefreshing} />
                    </div>
                    {runDetail ? (
                      <div className="flex flex-wrap items-center gap-2.5">
                        {runDetail.attempts.length === 0 && (
                          <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                            Exit: {runDetail.run.exitCode ?? "pending"}, Cost:{" "}
                            {formatUsd(runDetail.run.costUsd)}
                          </span>
                        )}
                        {isActiveRunStatus(runDetail.run.status) &&
                          (runDetail.run.isOwner ? (
                            <KillButton
                              key={runDetail.run._id}
                              kind="run"
                              killing={killingRunId === runDetail.run._id}
                              onKill={() => {
                                void handleKillRun(runDetail.run._id);
                              }}
                              getFallbackFocus={() =>
                                selectedRowOr(
                                  runsFeedRef.current,
                                  runsTabRef.current,
                                )
                              }
                            />
                          ) : (
                            <Badge variant="outline">Read-only</Badge>
                          ))}
                      </div>
                    ) : (
                      <span className="text-[13px] text-[var(--core-mute)]">
                        Select a run
                      </span>
                    )}
                  </div>

                  {runsLoading || runDetailLoading || runSelection.pending ? (
                    <InspectorPanelSkeleton />
                  ) : !activeRunId ? (
                    <EmptyState
                      title="No run selected"
                      description="Run details, attempt leases, and streaming stdout/stderr logs appear here as soon as a run starts."
                    />
                  ) : runDetail === undefined ? (
                    <InspectorPanelSkeleton />
                  ) : runDetail === null ? (
                    <EmptyState
                      title="Run unavailable"
                      description="The selected run record is no longer available. Pick another Run from the feed."
                    />
                  ) : (
                    <div className="flex flex-col gap-5 px-5 pb-5">
                      {killError && (
                        <Alert variant="destructive">
                          <AlertDescription>{killError}</AlertDescription>
                        </Alert>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="font-display text-[25px] leading-none tracking-[-0.02em] capitalize"
                          style={{
                            color: runStatusColor(runDetail.run.status),
                          }}
                        >
                          {runDetail.run.status.replace("_", " ")}
                        </span>
                        <span className="text-[13px] text-[var(--core-mute)]">
                          {joinMeta([
                            formatPolicyLabel(runDetail.run.policyUsed),
                            runDetail.run.source === "sdk" && "SDK",
                            runDetail.run.isByok && "BYOK",
                          ])}
                        </span>
                        {runDetail.run.failureClass && (
                          <Badge variant="destructive">
                            {formatFailureClassLabel(
                              runDetail.run.failureClass,
                            )}
                          </Badge>
                        )}
                        <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                          Started <StartedAt at={runDetail.run.createdAt} />
                        </span>
                      </div>

                      <div
                        tabIndex={0}
                        translate="no"
                        className="flex items-center gap-2 overflow-x-auto overscroll-x-contain rounded-[4px] bg-[var(--core-paper)] px-3.5 py-2.5 font-mono text-[13px] text-[var(--core-fg)]"
                      >
                        <span
                          className="font-semibold text-[var(--core-accent)]"
                          aria-hidden="true"
                        >
                          $
                        </span>
                        <span>{runDetail.run.command}</span>
                      </div>

                      <div className="flex flex-col gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="core-label">
                            Attempts and sandbox leases ({runAttemptCount})
                          </span>
                          <RunExplanationButton
                            runId={runDetail.run._id}
                            runStatus={runDetail.run.status}
                            attemptCount={runAttemptCount}
                            ownerSecret={ownerSecret}
                            enabled={explanationsEnabled}
                          />
                        </div>
                        {runDetail.attempts.length === 0 ? (
                          <div className="text-[13px] text-[var(--core-mute)]">
                            Waiting for Provider assignment…
                          </div>
                        ) : (
                          <div className="divide-y divide-[var(--core-line)]">
                            {runDetail.attempts.map((attempt) => {
                              const lease = runDetail.leases.find(
                                (item) => item.attemptId === attempt._id,
                              );
                              const showAttemptStatus =
                                runDetail.attempts.length > 1 ||
                                attempt.status !== runDetail.run.status;
                              return (
                                <div
                                  key={attempt._id}
                                  className="flex flex-col gap-1 py-2.5 text-[13px]"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="flex flex-wrap items-center gap-2 text-[15px]">
                                      <ProviderFlag
                                        providerId={attempt.providerId}
                                      />
                                      <span>
                                        Attempt {attempt.attemptNumber}:{" "}
                                        <strong>
                                          {formatProviderName(
                                            attempt.providerId,
                                          )}
                                        </strong>
                                      </span>
                                      {showAttemptStatus && (
                                        <span
                                          className="font-mono font-semibold capitalize"
                                          style={{
                                            color: runStatusColor(
                                              attempt.status,
                                            ),
                                          }}
                                        >
                                          ({attempt.status.replace("_", " ")})
                                        </span>
                                      )}
                                      {attempt.failureClass && (
                                        <Badge variant="destructive">
                                          {formatFailureClassLabel(
                                            attempt.failureClass,
                                          )}
                                        </Badge>
                                      )}
                                    </span>
                                    <span className="tabular-nums min-w-0 font-mono break-all text-[var(--core-mute)]">
                                      {attempt.sandboxRef == null ? (
                                        "no sandbox"
                                      ) : (
                                        <span translate="no">
                                          {attempt.sandboxRef}
                                        </span>
                                      )}
                                      , lease:{" "}
                                      <span
                                        className="font-semibold"
                                        style={{
                                          color: lease
                                            ? leaseStatusColor(lease.status)
                                            : "var(--core-mute)",
                                        }}
                                      >
                                        {lease ? lease.status : "none"}
                                      </span>
                                    </span>
                                  </div>
                                  <div className="tabular-nums text-[13px] text-[var(--core-mute)]">
                                    Boot {formatMs(attempt.bootMs)}, Exec{" "}
                                    {formatMs(attempt.execMs)}, Total{" "}
                                    {formatMs(attempt.bootMs + attempt.execMs)},
                                    Exit {attempt.exitCode ?? "pending"},{" "}
                                    {formatUsd(attempt.costUsd)}
                                  </div>
                                  {attempt.errorMessage && (
                                    <span className="break-words text-[var(--core-mute)]">
                                      {attempt.errorMessage}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      <RunExplanationCard
                        runId={runDetail.run._id}
                        ownerSecret={ownerSecret}
                        enabled={explanationsEnabled}
                      />

                      <div className="core-terminal">
                        <div className="core-term-head">
                          <span
                            className="font-mono text-[13px] font-medium"
                            style={{ color: "var(--terminal-muted)" }}
                          >
                            Output
                          </span>
                          <span
                            className="tabular-nums text-[13px]"
                            style={{ color: "var(--terminal-muted)" }}
                          >
                            {formatNumber(runDetail.logs.length)} chunks
                          </span>
                        </div>

                        <LogPane
                          key={runDetail.run._id}
                          logs={runDetail.logs}
                          ariaLabel="Streaming terminal logs"
                          className={`${isActiveRunStatus(runDetail.run.status) ? "min-h-56 " : ""}max-h-96 overflow-y-auto overscroll-contain px-4 py-3 font-mono text-[14px] leading-relaxed`}
                          empty={
                            <div style={{ color: "var(--terminal-muted)" }}>
                              Waiting for output…
                            </div>
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              </section>
            ) : (
              <section
                role="tabpanel"
                id={inspectorId + "-panel-sessions"}
                aria-labelledby={inspectorId + "-tab-sessions"}
                tabIndex={0}
                className="grid grid-cols-1 items-start gap-4 lg:grid-cols-12"
              >
                <div className="core-panel flex flex-col lg:col-span-5">
                  <div className="core-panel-head">
                    <div className="flex items-center gap-2">
                      <h2 className="core-panel-title">Sessions</h2>
                      <InlineRefreshingHint active={sessionsRefreshing} />
                    </div>
                    <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                      {sessions ? `${sessions.length} recent` : "Loading…"}
                    </span>
                  </div>

                  {sessions === undefined ? (
                    <FeedListSkeleton rows={4} />
                  ) : sessions.length === 0 ? (
                    <EmptyState
                      title="No stateful sessions yet"
                      description="Start a 2-minute demo session to try one, or open a Session with kubik.sessions in @kubik-dev/sdk."
                      actionLabel="Start 2-minute demo session"
                      onAction={() => {
                        void handleLaunchDemoSession();
                      }}
                      actionDisabled={launchingDemoSession}
                    />
                  ) : (
                    <div
                      ref={sessionsFeedRef}
                      className="max-h-[760px] xl:max-h-[1130px] overflow-y-auto overscroll-contain"
                    >
                      {sessions.map((sess) => {
                        const selected = activeSessionId === sess._id;
                        const active = isActiveSessionStatus(sess.status);
                        const displayCost = sess.settledCostUsd ?? sess.costUsd;
                        return (
                          <button
                            key={sess._id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setManualSessionId(sess._id);
                              setSessionError(null);
                            }}
                            className={`flex min-h-11 w-full shrink-0 cursor-pointer items-start gap-3 px-5 py-3.5 text-left transition-colors focus-visible:outline-offset-[-2px] ${
                              selected
                                ? "bg-[var(--core-selected)]"
                                : "hover:bg-[var(--core-selected)]"
                            }`}
                          >
                            <ProviderFlag
                              providerId={
                                sess.selectedProvider ?? sess.pinnedProvider
                              }
                            />
                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <span className="flex items-baseline justify-between gap-2">
                                <span className="truncate text-[15px] leading-tight font-semibold">
                                  {formatRunProviderLabel(
                                    sess.selectedProvider ??
                                      sess.pinnedProvider,
                                  )}
                                </span>
                                <span
                                  className="shrink-0 text-[14px] leading-tight font-semibold capitalize"
                                  style={{
                                    color: sessionStatusColor(
                                      sess.status,
                                      sess.failureClass,
                                    ),
                                  }}
                                >
                                  {formatSessionStatusLabel(
                                    sess.status,
                                    sess.failureClass,
                                  )}
                                </span>
                              </span>
                              <span
                                translate={sess.sandboxRef ? "no" : undefined}
                                className="truncate font-mono text-[13px]"
                              >
                                {formatSessionSandboxRef(
                                  sess.sandboxRef,
                                  sess.status,
                                )}
                              </span>
                              <span className="flex flex-wrap justify-between gap-x-3 text-[13px] leading-tight tabular-nums text-[var(--core-mute)]">
                                <span>
                                  {active ? (
                                    <SessionCountdown
                                      deadlineAt={sess.ttlDeadlineAt}
                                      prefix="TTL "
                                    />
                                  ) : (
                                    `${formatSessionTtlLabel(sess.ttlSeconds)}, closed`
                                  )}
                                  , {formatUsd(displayCost)}
                                  {sess.costSettled ? " settled" : ""}
                                </span>
                                <StartedAt at={sess.createdAt} />
                              </span>
                              <span className="text-[13px] leading-tight text-[var(--core-mute)]">
                                {joinMeta([
                                  formatPolicyLabel(sess.policyUsed),
                                  sess.source === "sdk" && "SDK",
                                  sess.isByok && "Your key",
                                  sess.visibility === "private" && "Private",
                                ])}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="core-panel flex flex-col lg:sticky lg:top-20 lg:col-span-7">
                  <div className="core-panel-head">
                    <div className="flex items-center gap-2">
                      <h2 className="core-panel-title">Session details</h2>
                      <InlineRefreshingHint active={sessionDetailRefreshing} />
                    </div>
                    {sessionDetail ? (
                      <div className="flex flex-wrap items-center gap-2.5">
                        <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                          {isActiveSessionStatus(
                            sessionDetail.session.status,
                          ) ? (
                            <SessionCountdown
                              deadlineAt={sessionDetail.session.ttlDeadlineAt}
                              prefix="TTL: "
                            />
                          ) : (
                            "Closed"
                          )}
                          ,{" "}
                          <span
                            title={formatSessionCostTitle(
                              sessionDetail.session.costSettled,
                            )}
                          >
                            {formatSessionCostLabel(
                              sessionDetail.session.settledCostUsd ??
                                sessionDetail.session.costUsd,
                              sessionDetail.session.costSettled,
                            )}
                          </span>
                        </span>
                        {isActiveSessionStatus(sessionDetail.session.status) &&
                          (sessionDetail.session.isOwner ? (
                            <KillButton
                              key={sessionDetail.session._id}
                              kind="session"
                              killing={
                                killingSessionId === sessionDetail.session._id
                              }
                              onKill={() => {
                                void handleKillSession(
                                  sessionDetail.session._id,
                                );
                              }}
                              getFallbackFocus={() =>
                                selectedRowOr(
                                  sessionsFeedRef.current,
                                  sessionsTabRef.current,
                                )
                              }
                            />
                          ) : (
                            <Badge variant="outline">Read-only</Badge>
                          ))}
                      </div>
                    ) : (
                      <span className="text-[13px] text-[var(--core-mute)]">
                        Select a session
                      </span>
                    )}
                  </div>

                  {sessionError && (
                    <div className="px-4 pt-4">
                      <Alert variant="destructive">
                        <AlertDescription>{sessionError}</AlertDescription>
                      </Alert>
                    </div>
                  )}

                  {sessionsLoading ||
                  sessionDetailLoading ||
                  sessionSelection.pending ? (
                    <InspectorPanelSkeleton />
                  ) : !activeSessionId ? (
                    <EmptyState
                      title="No session selected"
                      description="Stateful sandbox sessions, attached commands, lease TTLs, and streaming stdout/stderr logs appear here once launched."
                      actionLabel="Start 2-minute demo session"
                      onAction={() => {
                        void handleLaunchDemoSession();
                      }}
                      actionDisabled={launchingDemoSession}
                    />
                  ) : sessionDetail === undefined ? (
                    <InspectorPanelSkeleton />
                  ) : sessionDetail === null ? (
                    <EmptyState
                      title="Session unavailable"
                      description="The selected session record is no longer available. Pick another Session from the feed."
                    />
                  ) : (
                    <div className="flex flex-col gap-5 px-5 pb-5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className="font-display text-[25px] leading-none tracking-[-0.02em] capitalize"
                            style={{
                              color: sessionStatusColor(
                                sessionDetail.session.status,
                                sessionDetail.session.failureClass,
                              ),
                            }}
                          >
                            {formatSessionStatusLabel(
                              sessionDetail.session.status,
                              sessionDetail.session.failureClass,
                            )}
                          </span>
                          <span className="text-[13px] text-[var(--core-mute)]">
                            {joinMeta([
                              formatPolicyLabel(
                                sessionDetail.session.policyUsed,
                              ),
                              sessionDetail.session.source === "sdk" && "SDK",
                              sessionDetail.session.isByok && "BYOK",
                            ])}
                          </span>
                          {sessionDetail.session.failureClass && (
                            <Badge variant="destructive">
                              {formatFailureClassLabel(
                                sessionDetail.session.failureClass,
                              )}
                            </Badge>
                          )}
                          <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                            Started{" "}
                            <StartedAt at={sessionDetail.session.createdAt} />
                          </span>
                        </div>
                        <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                          Boot {formatMs(sessionDetail.session.bootMs)}, Lease:{" "}
                          <strong
                            style={{
                              color: sessionDetail.leases[0]
                                ? leaseStatusColor(
                                    sessionDetail.leases[0].status,
                                  )
                                : "var(--core-mute)",
                            }}
                          >
                            {formatSessionLeaseLabel(
                              sessionDetail.leases[0]?.status,
                              sessionDetail.session.status,
                            )}
                          </strong>
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-[4px] bg-[var(--core-paper)] px-3.5 py-2.5 text-[13px] text-[var(--core-mute)]">
                        <span className="min-w-0 truncate">
                          Sandbox:{" "}
                          <strong
                            translate={
                              sessionDetail.session.sandboxRef
                                ? "no"
                                : undefined
                            }
                            className="text-[var(--core-fg)]"
                          >
                            {formatSessionSandboxRef(
                              sessionDetail.session.sandboxRef,
                              sessionDetail.session.status,
                            )}
                          </strong>
                        </span>
                        <span className="tabular-nums">
                          {formatSessionTtlLabel(
                            sessionDetail.session.ttlSeconds,
                          )}
                        </span>
                      </div>

                      {sessionDetail.session._id === activeSessionId &&
                        sessionDetail.session.isOwner &&
                        sessionDetail.session.status === "ready" &&
                        sessionDetail.session.selectedProvider &&
                        providerOffersPreviews(
                          sessionDetail.session.selectedProvider,
                        ) && (
                          <SessionPreviewControl
                            key={activeSessionId}
                            sessionId={activeSessionId}
                            provider={sessionDetail.session.selectedProvider}
                            ownerSecret={ownerSecret}
                            credentials={
                              sessionDetail.session.isByok
                                ? byokCredentials
                                : undefined
                            }
                          />
                        )}

                      <div className="flex flex-col gap-2">
                        <span className="core-label">
                          Session commands ({sessionDetail.commands.length})
                        </span>
                        {sessionDetail.commands.length === 0 ? (
                          <div className="text-[13px] text-[var(--core-mute)]">
                            No commands executed in this session yet.
                          </div>
                        ) : (
                          <div className="flex max-h-48 flex-col divide-y divide-[var(--core-line)] overflow-y-auto overscroll-contain border-t border-[var(--core-line)]">
                            {sessionDetail.commands.map((cmd) => (
                              <div
                                key={cmd._id}
                                className="flex shrink-0 flex-col gap-1 py-2 text-[13px] [content-visibility:auto] [contain-intrinsic-height:auto_3rem]"
                              >
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span className="flex items-center gap-1.5 font-mono">
                                    <strong className="text-[var(--core-fg)]">
                                      #{cmd.commandNumber}
                                    </strong>
                                    <span className="text-[var(--core-mute)]">
                                      {cmd.mode}
                                    </span>
                                    <span
                                      className="font-semibold capitalize"
                                      style={{
                                        color:
                                          cmd.status === "succeeded"
                                            ? "var(--status-ok)"
                                            : cmd.status === "running" ||
                                                cmd.status === "queued"
                                              ? "var(--status-warn)"
                                              : "var(--status-err)",
                                      }}
                                    >
                                      {cmd.status.replace("_", " ")}
                                    </span>
                                  </span>
                                  <span className="tabular-nums text-[13px] text-[var(--core-mute)]">
                                    {cmd.mode === "detached" &&
                                    (cmd.status === "running" ||
                                      cmd.status === "queued")
                                      ? `poll ${formatSeconds(cmd.pollIntervalMs, { trimZero: true })}, `
                                      : ""}
                                    Exit {cmd.exitCode ?? "pending"}
                                  </span>
                                </div>
                                <div
                                  translate="no"
                                  className="truncate font-mono text-[13px] text-[var(--core-fg)]"
                                >
                                  $ {cmd.command}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="core-terminal">
                        <div className="core-term-head">
                          <span
                            className="font-mono text-[13px] font-medium"
                            style={{ color: "var(--terminal-muted)" }}
                          >
                            Output
                          </span>
                          <span
                            className="tabular-nums text-[13px]"
                            style={{ color: "var(--terminal-muted)" }}
                          >
                            {formatNumber(sessionDetail.logs.length)} chunks
                          </span>
                        </div>

                        <LogPane
                          key={sessionDetail.session._id}
                          logs={sessionDetail.logs}
                          ariaLabel="Session terminal logs"
                          className={`${isActiveSessionStatus(sessionDetail.session.status) ? "min-h-48 " : ""}max-h-80 overflow-y-auto overscroll-contain px-4 py-3 font-mono text-[14px] leading-relaxed`}
                          empty={
                            <div style={{ color: "var(--terminal-muted)" }}>
                              Waiting for session output…
                            </div>
                          }
                        />
                      </div>
                    </div>
                  )}
                </div>
              </section>
            )}
          </SectionErrorBoundary>
        </div>

        <div className="grid min-w-0 grid-cols-1 items-start gap-6 md:grid-cols-2 xl:grid-cols-1">
          <SectionErrorBoundary compact title="Provider fleet unavailable">
            <ProviderFleetStrip
              providers={providers}
              byokProviders={byokProviders}
              onOpenByok={onOpenByok}
              onToggleFault={async (providerId, faultMode) => {
                await toggleProviderFault({
                  providerId,
                  faultMode,
                  ownerSecret,
                });
              }}
            />
          </SectionErrorBoundary>
          <SectionErrorBoundary compact title="Routing policy unavailable">
            <RoutingPolicyBar
              policy={routingPolicy}
              onUpdatePolicy={async (args) => {
                await updateRoutingPolicy({ ...args, ownerSecret });
              }}
            />
          </SectionErrorBoundary>
        </div>
      </div>
    </main>
  );
}
