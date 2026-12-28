import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
} from "lucide-react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { EmptyState } from "@/components/AsyncStates";
import { ChainLine } from "@/components/ChainLine";
import { KillButton } from "@/components/KillButton";
import { LogPane } from "@/components/LogPane";
import type { ProviderSelection } from "@/components/QuickRunBar";
import { RaceTracks } from "@/components/RaceTracks";
import { RouteMap } from "@/components/RouteMap";
import { RunExplanation } from "@/components/RunExplanation";
import type { AppView } from "@/components/TopNav";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Skeleton } from "@/components/ui/skeleton";
import {
  getActiveByokProviders,
  type SessionByokCredentials,
} from "@/lib/byok";
import { isPlainLeftClick, viewToPath } from "@/lib/navigation";
import { useOwnerSecret } from "@/lib/owner";
import { COMMAND_PRESETS, type PresetRuntime } from "@/lib/presets";
import {
  loadLandingRunOptionsPanel,
  prefetchLandingRunOptionsPanel,
} from "@/lib/routePreload";
import {
  formatBootStallFallback,
  formatPolicyLabel,
  formatRunProviderLabel,
  type RoutingStrategy,
} from "@/lib/routingLabels";
import {
  formatUsd,
  getConvexHttpBaseUrl,
  hasEligibleByokExecution,
  isActiveRunStatus,
  isByokTarget,
  terminalStatusColor,
} from "@/lib/runDisplay";
import { submitFormOnModEnter } from "@/lib/keyboard";
import { formatMs, formatNumber, formatSeconds } from "@/lib/numberFormat";
import {
  buildRunSizeItems,
  formatSubmitError,
  resolveSizeChoice,
  sizeArgs,
  type SizeChoice,
} from "@/lib/sandboxSizes";
import { useStableQuery } from "@/lib/useStableQuery";

const LandingRunOptionsPanel = lazy(() =>
  loadLandingRunOptionsPanel().then((module) => ({
    default: module.LandingRunOptionsPanel,
  })),
);

export interface LandingPageProps {
  byokCredentials: SessionByokCredentials;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

const POLICY_OPTIONS: ReadonlyArray<RoutingStrategy> = [
  "fastest",
  "cheapest",
  "failover_chain",
];

const HTTP_ENDPOINTS: ReadonlyArray<{
  method: "GET" | "POST";
  path: string;
  summary: string;
}> = [
  { method: "POST", path: "/v1/runs", summary: "Submit routed or pinned run" },
  {
    method: "GET",
    path: "/v1/runs/:id",
    summary: "Read status, attempts, leases, and incremental logs",
  },
  {
    method: "POST",
    path: "/v1/runs/:id/kill",
    summary: "Abort active sandbox and release lease",
  },
  {
    method: "POST",
    path: "/v1/races",
    summary: "Fan out parallel provider runs",
  },
  {
    method: "GET",
    path: "/v1/races/:id",
    summary: "Read parallel lanes and Fastest or Cheapest summary",
  },
  {
    method: "GET",
    path: "/v1/providers",
    summary: "Read live fleet availability and pricing",
  },
  {
    method: "POST",
    path: "/v1/route-preview",
    summary: "Preview policy candidate ranking",
  },
];

/**
 * Landing page at `/`: a working command runner wired to a live route map of
 * every Provider, then failover, the latest Race, and the SDK.
 */
export function LandingPage({
  byokCredentials,
  onNavigate,
  onPrefetchView,
  onOpenByok,
  onPrefetchByok,
}: LandingPageProps) {
  const ownerSecret = useOwnerSecret();
  const [todayKey] = useState(() => new Date().toISOString().slice(0, 10));
  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  const providers = useQuery(api.providers.listProviders, { ownerSecret });
  const runs = useQuery(api.runs.listRuns, { limit: 6, ownerSecret });
  const leaseSummary = useQuery(api.runs.getLeaseSummary);
  const routingPolicy = useQuery(api.routing.getRoutingPolicy, { ownerSecret });
  const budgetStatus = useQuery(api.guardrails.getBudgetStatus, {
    dayKey: todayKey,
  });
  const latestRaces = useQuery(api.races.listRaces, { limit: 1, ownerSecret });

  // Local per-run policy override so clicking Fastest / Cheapest / Failover
  // uses the real policyOverride API without mutating shared workspace settings.
  const [policyOverride, setPolicyOverride] = useState<RoutingStrategy | null>(
    null,
  );
  const [selectedTarget, setSelectedTarget] =
    useState<ProviderSelection>("auto");
  const [chosenRunSize, setChosenRunSize] = useState<SizeChoice>("default");
  const hasLocal = providers?.some((provider) => provider.kind === "local");
  const runSize = resolveSizeChoice(
    chosenRunSize,
    buildRunSizeItems(byokProviders.length > 0, hasLocal),
  );

  const activePolicy: RoutingStrategy =
    policyOverride ?? routingPolicy?.strategy ?? "fastest";

  const { data: routePreview, isRefreshing: routePreviewRefreshing } =
    useStableQuery(api.routing.getRoutePreview, {
      pinnedProvider: selectedTarget === "auto" ? null : selectedTarget,
      policyOverride:
        selectedTarget === "auto" ? (policyOverride ?? undefined) : undefined,
      ...sizeArgs(runSize),
      byokProviders,
      dayKey: todayKey,
      ownerSecret,
    });

  const submitRun = useMutation(api.runs.submitRun);
  const executeRunWithByok = useAction(api.byok.executeRunWithByok);
  const killRun = useMutation(api.runs.killRun);

  const [command, setCommand] = useState(COMMAND_PRESETS[0].command);
  const [runtime, setRuntime] = useState<PresetRuntime>(
    COMMAND_PRESETS[0].runtime,
  );
  const [submittedRunId, setSubmittedRunId] = useState<Id<"runs"> | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [killing, setKilling] = useState(false);
  const [killError, setKillError] = useState<string | null>(null);

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [outputOpen, setOutputOpen] = useState(false);
  const optionsPanelId = useId();
  const runErrorId = useId();
  const outputPanelId = useId();

  const [copiedSdk, setCopiedSdk] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const commandInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const activeRunId = useMemo(() => {
    if (submittedRunId && runs?.some((run) => run._id === submittedRunId)) {
      return submittedRunId;
    }
    return submittedRunId ?? runs?.[0]?._id ?? null;
  }, [runs, submittedRunId]);

  const shouldSubscribeRunDetail = Boolean(
    activeRunId && (outputOpen || submittedRunId !== null),
  );

  const { data: runDetail } = useStableQuery(
    api.runs.getRunDetail,
    shouldSubscribeRunDetail && activeRunId
      ? { runId: activeRunId, ownerSecret }
      : "skip",
  );

  const isViewingSubmittedRun = Boolean(
    submittedRunId && runDetail && runDetail.run._id === submittedRunId,
  );
  const isSubmittedRunActive = Boolean(
    isViewingSubmittedRun &&
    runDetail &&
    isActiveRunStatus(runDetail.run.status),
  );

  const httpBaseUrl = getConvexHttpBaseUrl();
  const sdkSnippet = `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${httpBaseUrl}",
  apiKey: process.env.KUBIK_API_KEY!,
});

const route = await kubik.routePreview({ expectedSeconds: 10 });
console.log("Selected:", route.providerId, route.estimatedCostUsd);

const result = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  policy: "${activePolicy}",
  idempotencyKey: "landing-agent-001",
  onStdout: (chunk) => console.log(chunk),
  onStderr: (chunk) => console.error(chunk),
});`;

  async function handleExecuteRun(event: FormEvent) {
    event.preventDefault();
    const trimmed = command.trim();
    if (!trimmed) {
      setRunError("Enter a command before starting a run.");
      commandInputRef.current?.focus();
      return;
    }

    setSubmitting(true);
    setRunError(null);
    setKillError(null);
    setOutputOpen(true);
    try {
      const explicitProvider =
        selectedTarget === "auto" ? null : selectedTarget;
      const runPolicyOverride =
        explicitProvider === null ? (policyOverride ?? undefined) : undefined;
      const isByok = hasEligibleByokExecution(
        explicitProvider ?? routePreview?.providerId ?? null,
        routePreview?.candidates.map((candidate) => candidate.providerId),
        byokProviders,
      );
      if (isByok) {
        setSubmittedRunId(null);
      }
      const runId = isByok
        ? await executeRunWithByok({
            command: trimmed,
            runtime,
            providerId: explicitProvider,
            policyOverride: runPolicyOverride,
            ...sizeArgs(runSize),
            ownerSecret,
            credentials: byokCredentials,
          })
        : await submitRun({
            command: trimmed,
            runtime,
            providerId: explicitProvider ?? undefined,
            policyOverride: runPolicyOverride,
            ...sizeArgs(runSize),
            ownerSecret,
          });
      setSubmittedRunId(runId);
    } catch (error) {
      setRunError(formatSubmitError(error, "Failed to submit run."));
    } finally {
      setSubmitting(false);
    }
  }

  async function handleKillActiveRun(runId: Id<"runs">) {
    setKilling(true);
    setKillError(null);
    try {
      await killRun({ runId, ownerSecret });
    } catch (error) {
      setKillError(
        error instanceof Error ? error.message : "Failed to kill run.",
      );
    } finally {
      setKilling(false);
    }
  }

  async function handleCopySdkSnippet() {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(sdkSnippet);
      setCopiedSdk(true);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedSdk(false);
        copyTimerRef.current = null;
      }, 2000);
    } catch {
      setCopyError("Clipboard access unavailable. Copy the snippet manually.");
    }
  }

  const routeReadoutText = useMemo(() => {
    if (submitting) {
      return "Submitting run to live router…";
    }
    if (isViewingSubmittedRun && runDetail) {
      const target = formatRunProviderLabel(
        runDetail.run.selectedProvider ?? runDetail.run.pinnedProvider,
      );
      if (isActiveRunStatus(runDetail.run.status)) {
        const statusWord =
          runDetail.run.status === "booting"
            ? "Booting"
            : runDetail.run.status === "running"
              ? "Executing on"
              : "Queued for";
        return `${statusWord} ${target}…`;
      }
      const totalMs = runDetail.run.bootMs + runDetail.run.execMs;
      const exitLabel =
        runDetail.run.exitCode !== null
          ? `Exit ${runDetail.run.exitCode}`
          : runDetail.run.status.replace("_", " ");
      return `${target}, ${formatMs(totalMs)}, ${formatUsd(runDetail.run.costUsd)}, ${exitLabel}`;
    }

    if (routePreview === undefined) {
      return "Resolving live route…";
    }
    if (!routePreview.providerId || !routePreview.providerName) {
      return `No route: ${routePreview.reason}`;
    }

    const byokTag = isByokTarget(routePreview.providerId, byokProviders)
      ? " (BYOK)"
      : "";

    if (routePreview.strategy === "pinned") {
      return `${routePreview.providerName}${byokTag}, Pinned, about ${formatMs(routePreview.expectedBootMs)} to boot`;
    }
    if (routePreview.strategy === "cheapest") {
      return `${routePreview.providerName}${byokTag}, ${formatUsd(routePreview.estimatedCostUsd)} estimated`;
    }
    if (routePreview.strategy === "failover_chain") {
      const chainLabel =
        routePreview.candidates.length > 1
          ? routePreview.candidates
              .slice(0, 2)
              .map((candidate) => candidate.providerName)
              .join(" → ")
          : `${routePreview.providerName}${byokTag}`;
      const fallbackPart =
        routePreview.quickFallbackMs !== null
          ? `, ${formatBootStallFallback(routePreview.quickFallbackMs)}`
          : "";
      return `${chainLabel}${fallbackPart}`;
    }
    return `${routePreview.providerName}${byokTag}, about ${formatMs(routePreview.expectedTotalMs)} in total`;
  }, [
    byokProviders,
    isViewingSubmittedRun,
    routePreview,
    runDetail,
    submitting,
  ]);

  const routeHasError = Boolean(
    !submitting &&
    !isViewingSubmittedRun &&
    routePreview !== undefined &&
    routePreview.providerId === null,
  );

  const latestRace = latestRaces?.[0] ?? null;
  const latestRaceDetail = useQuery(
    api.races.getRaceDetail,
    latestRace ? { raceId: latestRace.race._id, ownerSecret } : "skip",
  );

  const runProviderId =
    isViewingSubmittedRun && runDetail
      ? (runDetail.run.selectedProvider ?? runDetail.run.pinnedProvider)
      : null;
  const mapActiveId = runProviderId ?? routePreview?.providerId ?? null;
  const chainPreview = routingPolicy?.chain.slice(0, 4) ?? [];

  const optionsSummary = runSize !== "default" ? ` (${runSize})` : "";

  function linkTo(view: Exclude<AppView, "landing">) {
    return {
      href: viewToPath(view),
      onPointerEnter: () => onPrefetchView?.(view),
      onFocus: () => onPrefetchView?.(view),
      onClick: (event: MouseEvent<HTMLAnchorElement>) => {
        if (!isPlainLeftClick(event)) return;
        event.preventDefault();
        onNavigate(view);
      },
    };
  }

  return (
    <main id="main-content" tabIndex={-1}>
      <section
        aria-label="Kubik sandbox router overview"
        className="core-hero-band pt-8 pb-10 sm:pt-12 xl:pb-14"
      >
        <div className="core-wrap">
          <div className="flex flex-col justify-between gap-x-10 gap-y-4 pb-8 xl:flex-row xl:items-end xl:pb-10">
            <h1 className="core-h1">
              One command.
              <br />
              Any sandbox.
            </h1>
            <p className="max-w-[34ch] text-[18px] leading-snug font-medium xl:pb-2 xl:text-[21px]">
              Send code to the fastest or cheapest sandbox. If one stalls, the
              next one takes over.
            </p>
          </div>

          <div
            id="providers"
            className="core-panel grid grid-cols-1 gap-y-7 rounded-[14px] p-4 sm:p-7 xl:grid-cols-[minmax(0,0.74fr)_minmax(0,1fr)] xl:items-center xl:gap-x-0 xl:p-8"
          >
            <div className="min-w-0 xl:pr-3">
              <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pb-3">
                <span className="text-[17px] font-bold">Route by</span>
                <div
                  className="core-segment"
                  role="group"
                  aria-label="Routing policy"
                >
                  {POLICY_OPTIONS.map((strategy) => (
                    <button
                      key={strategy}
                      type="button"
                      aria-pressed={
                        selectedTarget === "auto" && activePolicy === strategy
                      }
                      onClick={() => {
                        setPolicyOverride(strategy);
                        setSelectedTarget("auto");
                        setSubmittedRunId(null);
                        setRunError(null);
                      }}
                    >
                      {strategy === "failover_chain"
                        ? "Failover"
                        : formatPolicyLabel(strategy)}
                    </button>
                  ))}
                </div>
              </div>

              <form
                onSubmit={(event) => {
                  void handleExecuteRun(event);
                }}
                className="core-prompt"
              >
                <b className="core-prompt-dollar" aria-hidden="true">
                  $
                </b>
                <input
                  ref={commandInputRef}
                  type="text"
                  name="command"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="Sandbox command"
                  aria-invalid={Boolean(runError)}
                  aria-describedby={runError ? runErrorId : undefined}
                  value={command}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    if (runError) setRunError(null);
                  }}
                  onKeyDown={submitFormOnModEnter}
                  placeholder="uname -a && python3 --version && node -v…"
                  className="core-prompt-input"
                />
                <button
                  type="submit"
                  aria-busy={submitting}
                  disabled={
                    submitting ||
                    !providers ||
                    providers.length === 0 ||
                    (routePreview !== undefined &&
                      routePreview.providerId === null)
                  }
                  className="core-prompt-cta"
                >
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                  >
                    <path d="M6 5v14l12-7Z" fill="currentColor" />
                  </svg>
                  <span>{submitting ? "Running…" : "Run"}</span>
                </button>
              </form>

              {runError && (
                <div className="mt-3">
                  <Alert id={runErrorId} variant="destructive">
                    <AlertDescription className="text-[13px]">
                      {runError}
                    </AlertDescription>
                  </Alert>
                </div>
              )}

              {killError && (
                <div className="mt-3">
                  <Alert variant="destructive">
                    <AlertDescription className="text-[13px]">
                      {killError}
                    </AlertDescription>
                  </Alert>
                </div>
              )}

              <div className="mt-3 flex min-h-9 items-center gap-3 text-[15px] font-medium tabular-nums">
                <div
                  role="status"
                  aria-live="polite"
                  className="flex min-w-0 items-center"
                >
                  {routePreview === undefined &&
                  !submitting &&
                  !isViewingSubmittedRun ? (
                    <>
                      <Skeleton className="h-4 w-52" />
                      <span className="sr-only">Resolving live route</span>
                    </>
                  ) : (
                    <span
                      className={`min-w-0 truncate transition-opacity duration-150 ${
                        routePreviewRefreshing &&
                        !submitting &&
                        !isViewingSubmittedRun
                          ? "opacity-70"
                          : ""
                      }`}
                      style={
                        routeHasError
                          ? { color: "var(--status-err)" }
                          : undefined
                      }
                      title={routeReadoutText}
                    >
                      {routeReadoutText}
                    </span>
                  )}
                </div>
                {!outputOpen &&
                  isSubmittedRunActive &&
                  runDetail &&
                  runDetail.run.isOwner && (
                    <KillButton
                      key={runDetail.run._id}
                      kind="run"
                      compact
                      killing={killing}
                      onKill={() => {
                        void handleKillActiveRun(runDetail.run._id);
                      }}
                      getFallbackFocus={() => commandInputRef.current}
                      className="ml-auto shrink-0"
                    />
                  )}
              </div>

              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="core-chip-btn"
                  aria-expanded={optionsOpen}
                  aria-controls={optionsPanelId}
                  onPointerEnter={prefetchLandingRunOptionsPanel}
                  onFocus={prefetchLandingRunOptionsPanel}
                  onClick={() => {
                    setOptionsOpen((open) => !open);
                  }}
                >
                  <SlidersHorizontalIcon
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  Examples and size{optionsSummary}
                </button>
                <button
                  type="button"
                  className="core-chip-btn"
                  aria-expanded={outputOpen}
                  aria-controls={outputPanelId}
                  onClick={() => {
                    setOutputOpen((open) => !open);
                  }}
                >
                  <TerminalIcon
                    className="h-4 w-4 shrink-0"
                    aria-hidden="true"
                  />
                  {outputOpen ? "Hide output" : "Show output"}
                </button>
              </div>

              {/* Collapsible Presets, Runtime, Provider Pinning, and BYOK */}
              {optionsOpen && (
                <Suspense
                  fallback={
                    <div
                      id={optionsPanelId}
                      role="status"
                      aria-busy="true"
                      className="mt-3 flex flex-col gap-3 rounded-[8px] bg-[var(--core-paper)] p-4"
                    >
                      <span className="sr-only">Loading run options…</span>
                      <Skeleton className="h-[156px] w-full" />
                    </div>
                  }
                >
                  <LandingRunOptionsPanel
                    id={optionsPanelId}
                    command={command}
                    runtime={runtime}
                    selectedSize={runSize}
                    hasLocal={hasLocal}
                    onSelectSize={(value) => {
                      setChosenRunSize(value);
                      setSubmittedRunId(null);
                    }}
                    routePreview={routePreview}
                    byokProviders={byokProviders}
                    onSelectPreset={(preset) => {
                      setCommand(preset.command);
                      setRuntime(preset.runtime);
                      setRunError(null);
                    }}
                    onSelectRuntime={(rt) => {
                      setRuntime(rt);
                    }}
                    onOpenByok={onOpenByok}
                    onPrefetchByok={onPrefetchByok}
                  />
                </Suspense>
              )}

              {/* Collapsible / Auto-opening Live Sandbox Output Stream */}
              {outputOpen && (
                <div
                  id={outputPanelId}
                  role="region"
                  aria-label="Live sandbox output"
                  className="core-terminal mt-3"
                >
                  <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 px-4 pt-3 text-[13px]">
                    <div className="flex flex-wrap items-center gap-2">
                      {runDetail ? (
                        <>
                          <span className="font-semibold">
                            {formatRunProviderLabel(
                              runDetail.run.selectedProvider ??
                                runDetail.run.pinnedProvider,
                            )}
                          </span>
                          {runDetail.run.isByok && (
                            <span style={{ color: "var(--terminal-muted)" }}>
                              (BYOK)
                            </span>
                          )}
                          {runDetail.run.visibility === "private" && (
                            <span style={{ color: "var(--terminal-muted)" }}>
                              (Private)
                            </span>
                          )}
                          <span
                            className="font-semibold capitalize"
                            style={{
                              color: terminalStatusColor(runDetail.run.status),
                            }}
                          >
                            {runDetail.run.status.replace("_", " ")}
                          </span>
                          <span style={{ color: "var(--terminal-muted)" }}>
                            Boot {formatMs(runDetail.run.bootMs)} / Exec{" "}
                            {formatMs(runDetail.run.execMs)},{" "}
                            {formatUsd(runDetail.run.costUsd)}
                          </span>
                        </>
                      ) : (
                        <span style={{ color: "var(--terminal-muted)" }}>
                          Output
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {runDetail &&
                        isActiveRunStatus(runDetail.run.status) &&
                        runDetail.run.isOwner && (
                          <KillButton
                            key={runDetail.run._id}
                            kind="run"
                            tone="terminal"
                            killing={killing}
                            onKill={() => {
                              void handleKillActiveRun(runDetail.run._id);
                            }}
                            getFallbackFocus={() => commandInputRef.current}
                          />
                        )}
                      <a {...linkTo("console")} className="core-term-btn">
                        <span>Console</span>
                        <ArrowUpRightIcon
                          className="h-3 w-3"
                          aria-hidden="true"
                        />
                      </a>
                    </div>
                  </div>

                  <LogPane
                    key={activeRunId ?? "none"}
                    logs={
                      runs !== undefined && activeRunId && runDetail
                        ? runDetail.logs
                        : []
                    }
                    ariaLabel="Streaming terminal logs"
                    rowGapClassName="gap-2.5"
                    className="min-h-28 max-h-48 overflow-y-auto overscroll-contain px-4 py-3 font-mono text-[13px] leading-relaxed"
                    empty={
                      runs === undefined ? (
                        <Skeleton className="h-9 w-full bg-white/15" />
                      ) : !activeRunId ? (
                        <div style={{ color: "var(--terminal-muted)" }}>
                          Ready to execute. Press Run above to stream live
                          stdout and stderr.
                        </div>
                      ) : runDetail === undefined ? (
                        <div style={{ color: "var(--terminal-muted)" }}>
                          Connecting to live run stream…
                        </div>
                      ) : runDetail === null ? (
                        <div style={{ color: "var(--terminal-muted)" }}>
                          Selected run record is no longer available.
                        </div>
                      ) : (
                        <div style={{ color: "var(--terminal-muted)" }}>
                          Waiting for sandbox output…
                        </div>
                      )
                    }
                  />
                </div>
              )}

              {outputOpen && runDetail && (
                <RunExplanation
                  runId={runDetail.run._id}
                  runStatus={runDetail.run.status}
                  attemptCount={runDetail.attempts.length}
                  ownerSecret={ownerSecret}
                  compact
                  className="mt-3"
                />
              )}
            </div>

            {providers === undefined ? (
              <div
                role="status"
                aria-busy="true"
                aria-label="Providers loading"
              >
                <Skeleton className="h-[540px] w-full" />
              </div>
            ) : providers.length === 0 ? (
              <EmptyState
                title="No Providers are set up on this deployment"
                description="Add your own Provider keys (BYOK) to run commands."
                actionLabel="Provider keys (BYOK)"
                onAction={onOpenByok}
              />
            ) : (
              <RouteMap
                providers={providers}
                candidateIds={
                  selectedTarget === "auto"
                    ? (routePreview?.candidates.map(
                        (candidate) => candidate.providerId,
                      ) ?? [])
                    : providers
                        .filter(
                          (provider) =>
                            provider.status !== "unconfigured" ||
                            isByokTarget(provider.providerId, byokProviders),
                        )
                        .map((provider) => provider.providerId)
                }
                activeId={mapActiveId}
                pinnedId={selectedTarget === "auto" ? null : selectedTarget}
                showOrder={activePolicy === "failover_chain"}
                running={isSubmittedRunActive || submitting}
                byokProviders={byokProviders}
                budgetTripped={Boolean(budgetStatus?.tripped)}
                onPin={(providerId) => {
                  setSelectedTarget(providerId ?? "auto");
                  setSubmittedRunId(null);
                  setRunError(null);
                }}
                onAddKey={onOpenByok}
              />
            )}
          </div>

          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 pt-7 tabular-nums sm:grid-cols-4">
            {[
              {
                label: "Active leases",
                value: leaseSummary && formatNumber(leaseSummary.active),
              },
              {
                label: "Leases released",
                value: leaseSummary && formatNumber(leaseSummary.released),
              },
              {
                label: "Shared-key spend today",
                value: budgetStatus && formatUsd(budgetStatus.spentUsd, 2),
              },
              {
                label: "Daily shared-key cap",
                value:
                  budgetStatus &&
                  (budgetStatus.capUsd === 0
                    ? "Unlimited"
                    : formatUsd(budgetStatus.capUsd, 2)),
              },
            ].map((stat) => (
              <div key={stat.label} className="flex flex-col-reverse">
                <dt className="text-[14px] font-medium">{stat.label}</dt>
                <dd className="text-[30px] leading-none font-extrabold tracking-[-0.03em]">
                  {stat.value ?? (
                    <Skeleton className="my-1 h-6 w-20 bg-current/15" />
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section aria-label="Failover" className="py-16 lg:py-24">
        <div className="core-wrap grid grid-cols-1 gap-10 lg:grid-cols-2 lg:items-center lg:gap-20">
          <div className="flex flex-col items-start gap-5">
            <h2 className="core-section-h2">
              When a sandbox stalls, the next one takes the Run
            </h2>
            <p className="max-w-[56ch] text-[17px] text-[var(--core-mute)]">
              Failover starts if a Provider errors or takes too long to boot.
              Two infrastructure failures in a row put it into Cooldown for 60
              seconds, and routing skips it. If your command exits with an
              error, it is not run again.
            </p>
            <a className="core-cta" {...linkTo("routing")}>
              Set your Failover chain
            </a>
          </div>
          {routingPolicy === undefined ? (
            <Skeleton className="h-[230px] w-full" />
          ) : (
            <ChainLine
              chain={chainPreview}
              notes={chainPreview.map((_, index) =>
                index === 0
                  ? `Gets every Run first, with ${formatSeconds(routingPolicy.quickFallbackMs, { trimZero: true })} to boot`
                  : index === 1
                    ? "Takes over if the first one stalls"
                    : `Position ${index + 1}`,
              )}
            />
          )}
        </div>
      </section>

      <section
        id="race"
        aria-label="Race Playground"
        className="bg-[var(--core-surface)] py-16 lg:py-24"
      >
        <div className="core-wrap flex flex-col gap-8">
          <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-end">
            <div className="flex flex-col gap-4">
              <h2 className="core-section-h2">
                Race 2 to 4 Providers on one command
              </h2>
              <p className="max-w-[60ch] text-[17px] text-[var(--core-mute)]">
                Compare boot time, run time and cost, then promote the winner
                into your Routing Policy.
              </p>
            </div>
            <a className="core-cta shrink-0 self-start" {...linkTo("race")}>
              Open Race Playground
            </a>
          </div>

          {latestRaces === undefined ||
          (latestRace && latestRaceDetail === undefined) ? (
            <Skeleton className="h-[320px] w-full" />
          ) : latestRaceDetail && latestRaceDetail.lanes.length > 0 ? (
            <div className="flex min-w-0 flex-col gap-4">
              <p className="flex min-w-0 flex-wrap gap-x-3 text-[15px]">
                <span className="font-bold">Latest race</span>
                <code className="min-w-0 truncate font-mono text-[14px] text-[var(--core-mute)]">
                  $ {latestRaceDetail.race.command}
                </code>
              </p>
              <RaceTracks
                runs={latestRaceDetail.lanes.map((lane) => lane.run)}
                fastestRunId={
                  latestRaceDetail.status === "completed"
                    ? latestRaceDetail.fastestRunId
                    : null
                }
                cheapestRunId={
                  latestRaceDetail.status === "completed"
                    ? latestRaceDetail.cheapestRunId
                    : null
                }
              />
            </div>
          ) : (
            <p className="text-[16px] text-[var(--core-mute)]">
              No races recorded yet. Launch one and its lanes show up here.
            </p>
          )}
        </div>
      </section>

      <section
        id="sdk"
        aria-label="Connected TypeScript SDK and HTTP API"
        className="py-16 lg:pt-24 lg:pb-14"
      >
        <div className="core-wrap grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] lg:gap-16">
          <div className="flex min-w-0 flex-col items-start gap-5">
            <h2 className="core-section-h2">
              Send Runs from your agents with the TypeScript SDK
            </h2>
            <p className="max-w-[56ch] text-[17px] text-[var(--core-mute)]">
              Create an API key. Runs follow your Routing Policy and show up in
              Mission Control.
            </p>
            <ul className="w-full divide-y divide-[var(--core-line)]">
              {HTTP_ENDPOINTS.map((endpoint) => (
                <li
                  key={`${endpoint.method}-${endpoint.path}`}
                  className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-0.5 py-2.5 xl:grid-cols-[auto_12rem_minmax(0,1fr)]"
                >
                  <span
                    className="core-docs-method"
                    data-method={endpoint.method}
                  >
                    {endpoint.method}
                  </span>
                  <code className="font-mono text-[14px] font-semibold">
                    {endpoint.path}
                  </code>
                  <span className="col-start-2 text-[14px] text-[var(--core-mute)] xl:col-start-3">
                    {endpoint.summary}
                  </span>
                </li>
              ))}
            </ul>
            <a className="core-cta" {...linkTo("routing")}>
              Create an API key
            </a>
          </div>

          <div className="core-terminal min-w-0">
            <div className="core-term-head">
              <span>@kubik-dev/sdk quickstart</span>
              <button
                type="button"
                onClick={() => {
                  void handleCopySdkSnippet();
                }}
                className="core-term-btn"
              >
                {copiedSdk ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedSdk ? "Copied" : "Copy snippet"}</span>
              </button>
              <span role="status" className="sr-only">
                {copiedSdk ? "Copied snippet to clipboard." : ""}
              </span>
            </div>

            {copyError && (
              <div
                role="alert"
                className="px-4 py-2 text-[13px]"
                style={{ color: "var(--terminal-err)" }}
              >
                {copyError}
              </div>
            )}

            <pre className="overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed">
              <code>{sdkSnippet}</code>
            </pre>
          </div>
        </div>
      </section>
    </main>
  );
}
