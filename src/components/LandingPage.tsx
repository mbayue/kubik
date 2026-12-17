import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  KeyRoundIcon,
  OctagonXIcon,
  SlidersHorizontalIcon,
  TerminalIcon,
} from "lucide-react";
import { useAction, useMutation, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { EmptyState } from "@/components/AsyncStates";
import {
  CoreSculptureCanvas,
  type CoreActiveLayer,
} from "@/components/CoreSculptureCanvas";
import type { ProviderSelection } from "@/components/QuickRunBar";
import type { AppView } from "@/components/TopNav";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  getActiveByokProviders,
  type SessionByokCredentials,
} from "@/lib/byok";
import { useOwnerSecret } from "@/lib/owner";
import {
  COMMAND_PRESETS,
  RACE_PRESETS,
  type PresetRuntime,
} from "@/lib/presets";
import {
  formatUsd,
  getConvexHttpBaseUrl,
  hasEligibleByokExecution,
  isActiveRunStatus,
  isByokTarget,
  logStreamColor,
  providerStatusColor,
  terminalStatusColor,
} from "@/lib/runDisplay";
import type { KubikTheme } from "@/lib/theme";
import { useStableQuery } from "@/lib/useStableQuery";

type RoutingStrategy = "fastest" | "cheapest" | "failover_chain";

export interface LandingPageProps {
  theme: KubikTheme;
  byokCredentials: SessionByokCredentials;
  onNavigate: (view: AppView) => void;
  onPrefetchView?: (view: AppView) => void;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

const POLICY_OPTIONS: ReadonlyArray<{
  value: RoutingStrategy;
  label: string;
  figLabel: string;
  layer: CoreActiveLayer;
}> = [
  { value: "fastest", label: "Fastest", figLabel: "Latency", layer: 0 },
  { value: "cheapest", label: "Cheapest", figLabel: "Cost", layer: 1 },
  {
    value: "failover_chain",
    label: "Failover",
    figLabel: "Fallback",
    layer: 2,
  },
];

const RUNTIMES: ReadonlyArray<PresetRuntime> = ["bash", "python", "node"];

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

function formatFallbackSeconds(ms: number): string {
  const seconds = ms / 1000;
  const formatted = Number.isInteger(seconds)
    ? String(seconds)
    : seconds.toFixed(1).replace(/\.0$/, "");
  return `${formatted} s fallback`;
}

function policyDisplayName(strategy: RoutingStrategy): string {
  switch (strategy) {
    case "fastest":
      return "Fastest";
    case "cheapest":
      return "Cheapest";
    case "failover_chain":
      return "Failover";
  }
}

/**
 * Core landing page at `/` featuring the isometric halftone dither sculpture,
 * live policy-overridable command runner, collapsible secondary controls, and
 * live fleet/benchmark/SDK sections below the fold.
 */
export function LandingPage({
  theme,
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

  const activePolicy: RoutingStrategy =
    policyOverride ?? routingPolicy?.strategy ?? "fastest";

  const {
    data: routePreview,
    isRefreshing: routePreviewRefreshing,
  } = useStableQuery(api.routing.getRoutePreview, {
    pinnedProvider: selectedTarget === "auto" ? null : selectedTarget,
    policyOverride:
      selectedTarget === "auto" ? (policyOverride ?? undefined) : undefined,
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
  const [runPulseKey, setRunPulseKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [killing, setKilling] = useState(false);
  const [killError, setKillError] = useState<string | null>(null);

  const [optionsOpen, setOptionsOpen] = useState(false);
  const [outputOpen, setOutputOpen] = useState(false);

  const [copiedSdk, setCopiedSdk] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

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

  const { data: runDetail } = useStableQuery(
    api.runs.getRunDetail,
    activeRunId ? { runId: activeRunId, ownerSecret } : "skip",
  );

  const isViewingSubmittedRun = Boolean(
    submittedRunId && runDetail && runDetail.run._id === submittedRunId,
  );
  const isSubmittedRunActive = Boolean(
    isViewingSubmittedRun &&
    runDetail &&
    isActiveRunStatus(runDetail.run.status),
  );
  const isAnyRunActive = Boolean(
    runDetail && isActiveRunStatus(runDetail.run.status),
  );

  const activePolicyMeta =
    POLICY_OPTIONS.find((opt) => opt.value === activePolicy) ??
    POLICY_OPTIONS[0];

  const figCaption = useMemo(() => {
    if (submitting) {
      return "Queueing";
    }
    if (isViewingSubmittedRun && runDetail) {
      switch (runDetail.run.status) {
        case "queued":
          return "Queued";
        case "booting":
          return "Booting";
        case "running":
          return "Executing";
        case "succeeded":
          return "Lease released";
        case "killed":
          return "Run killed";
        case "failed":
        case "timed_out":
          return "Run ended";
      }
    }
    if (selectedTarget !== "auto") {
      return "Pinned";
    }
    return activePolicyMeta.figLabel;
  }, [
    activePolicyMeta.figLabel,
    isViewingSubmittedRun,
    runDetail,
    selectedTarget,
    submitting,
  ]);

  const selectItems: Array<{
    label: string;
    value: ProviderSelection;
    disabled?: boolean;
  }> = [
    {
      label: `Auto (${policyDisplayName(activePolicy)})`,
      value: "auto",
      disabled: false,
    },
    ...(providers ?? []).map((provider) => {
      const isByok = isByokTarget(provider.providerId, byokProviders);
      if (isByok) {
        return {
          label: `${provider.name} (BYOK)`,
          value: provider.providerId,
          disabled: false,
        };
      }
      if (budgetStatus?.tripped) {
        return {
          label: `${provider.name} (budget cap)`,
          value: provider.providerId,
          disabled: true,
        };
      }
      return {
        label:
          provider.status === "unconfigured"
            ? `${provider.name} (unconfigured)`
            : `${provider.name} (Cloud)`,
        value: provider.providerId,
        disabled: provider.status === "unconfigured",
      };
    }),
  ];

  const httpBaseUrl = getConvexHttpBaseUrl();
  const sdkSnippet = `import { createKubikClient } from "@kubik/sdk";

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
      return;
    }

    setSubmitting(true);
    setRunError(null);
    setKillError(null);
    setOutputOpen(true);
    setRunPulseKey((count) => count + 1);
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
            ownerSecret,
            credentials: byokCredentials,
          })
        : await submitRun({
            command: trimmed,
            runtime,
            providerId: explicitProvider ?? undefined,
            policyOverride: runPolicyOverride,
            ownerSecret,
          });
      setSubmittedRunId(runId);
    } catch (error) {
      setRunError(
        error instanceof Error ? error.message : "Failed to submit run.",
      );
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
      const target =
        runDetail.run.selectedProvider ??
        runDetail.run.pinnedProvider ??
        "auto";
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
      return `${target} · ${totalMs} ms · ${formatUsd(runDetail.run.costUsd)} · ${exitLabel}`;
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
      return `${routePreview.providerName}${byokTag} · Pinned · ~${routePreview.expectedBootMs} ms boot`;
    }
    if (routePreview.strategy === "cheapest") {
      return `${routePreview.providerName}${byokTag} · ${formatUsd(routePreview.estimatedCostUsd)} estimated`;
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
          ? ` · ${formatFallbackSeconds(routePreview.quickFallbackMs)}`
          : "";
      return `${chainLabel}${fallbackPart}`;
    }
    return `${routePreview.providerName}${byokTag} · ~${routePreview.expectedTotalMs} ms estimated`;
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

  const configuredCount = useMemo(() => {
    if (!providers) return 0;
    return providers.filter(
      (provider) =>
        provider.status !== "unconfigured" ||
        isByokTarget(provider.providerId, byokProviders),
    ).length;
  }, [byokProviders, providers]);

  const heroFootStatus = useMemo(() => {
    const parts: string[] = [];
    if (byokProviders.length > 0) {
      parts.push(`BYOK active (${byokProviders.join(", ")})`);
    } else {
      parts.push(configuredCount > 0 ? "Cloud pool active" : "Add BYOK keys to run");
    }
    if (providers && providers.length > 0) {
      parts.push(`${configuredCount}/${providers.length} providers ready`);
    }
    if (leaseSummary) {
      parts.push(`${leaseSummary.active} active leases`);
    }
    return parts.join(" · ");
  }, [byokProviders, configuredCount, leaseSummary, providers]);

  const latestRace = latestRaces?.[0] ?? null;

  return (
    <main id="main-content" className="bg-background text-foreground">
      {/* Band 1: Core Hero & Isometric Dither Sculpture */}
      <section
        aria-label="Kubik sandbox router overview"
        className="core-hero-band border-b border-[var(--core-line)]"
      >
        <div className="core-wrap core-hero">
          <div className="min-w-0">
            <div className="core-kicker">Sandbox router</div>
            <h1 className="core-h1">
              One command.
              <br />
              <span>Any sandbox.</span>
            </h1>
            <p className="core-lead">
              Send code to the fastest or cheapest sandbox. Switch providers
              automatically if one stalls.
            </p>

            <div className="core-play">
              <div className="core-line">
                <span className="core-policy-label">Route by</span>
                <div
                  className="core-segment"
                  role="group"
                  aria-label="Routing policy"
                >
                  {POLICY_OPTIONS.map((option) => {
                    const pressed =
                      selectedTarget === "auto" &&
                      activePolicy === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={pressed}
                        onClick={() => {
                          setPolicyOverride(option.value);
                          setSelectedTarget("auto");
                          setSubmittedRunId(null);
                          setRunError(null);
                        }}
                      >
                        {option.label}
                      </button>
                    );
                  })}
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
                  type="text"
                  aria-label="Sandbox command"
                  value={command}
                  onChange={(event) => {
                    setCommand(event.target.value);
                    if (runError) setRunError(null);
                  }}
                  placeholder="uname -a && python3 --version && node -v"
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
                    width="15"
                    height="15"
                    fill="none"
                  >
                    <path d="M6 5v14l12-7Z" fill="currentColor" />
                  </svg>
                  <span>{submitting ? "Running" : "Run"}</span>
                </button>
              </form>

              {runError && (
                <div className="mt-3">
                  <Alert variant="destructive">
                    <AlertDescription className="text-[13px]">
                      {runError}
                    </AlertDescription>
                  </Alert>
                </div>
              )}

              <div
                className="core-result tabular-nums"
                aria-label="Live route preview"
                aria-live="polite"
              >
                <svg
                  aria-hidden="true"
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  stroke="currentColor"
                  fill="none"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M3 12h5c6 0 3-7 9-7h4m-4-3 4 3-4 3M9 12c5 0 2 7 8 7h4m-4-3 4 3-4 3" />
                </svg>
                {routePreview === undefined && !submitting && !isViewingSubmittedRun ? (
                  <>
                    <Skeleton className="h-4 w-52" />
                    <span className="sr-only">Resolving live route</span>
                  </>
                ) : (
                  <span
                    className={`min-w-0 truncate transition-opacity duration-150 ${
                      routePreviewRefreshing && !submitting && !isViewingSubmittedRun
                        ? "opacity-70"
                        : ""
                    }`}
                    style={
                      routeHasError ? { color: "var(--status-err)" } : undefined
                    }
                    title={routeReadoutText}
                  >
                    {routeReadoutText}
                  </span>
                )}
                {isSubmittedRunActive && runDetail && runDetail.run.isOwner && (
                  <button
                    type="button"
                    disabled={killing}
                    onClick={() => {
                      void handleKillActiveRun(runDetail.run._id);
                    }}
                    className="ml-auto inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[4px] border border-[var(--status-err)] px-2.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--status-err)] transition-opacity hover:opacity-80 sm:min-h-7"
                  >
                    <OctagonXIcon className="h-3 w-3" aria-hidden="true" />
                    <span>{killing ? "Killing" : "Kill"}</span>
                  </button>
                )}
              </div>

              {/* Quiet secondary disclosure bar keeping single-line stability on mobile */}
              <div className="mt-3 flex flex-nowrap items-center justify-between gap-2 text-[12px] text-[var(--core-mute)]">
                <button
                  type="button"
                  aria-expanded={optionsOpen}
                  onClick={() => {
                    setOptionsOpen((open) => !open);
                  }}
                  className="inline-flex min-h-11 min-w-0 items-center gap-1.5 font-mono transition-colors hover:text-[var(--core-fg)] sm:min-h-8"
                >
                  <SlidersHorizontalIcon
                    className="h-3.5 w-3.5 shrink-0 text-[var(--core-accent)]"
                    aria-hidden="true"
                  />
                  <span className="truncate">
                    Presets, pin &amp; BYOK
                    {selectedTarget !== "auto"
                      ? ` (${selectedTarget})`
                      : byokProviders.length > 0
                        ? ` (${byokProviders.length} BYOK)`
                        : ""}
                  </span>
                  <ChevronDownIcon
                    className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
                      optionsOpen ? "rotate-180" : ""
                    }`}
                    aria-hidden="true"
                  />
                </button>

                <button
                  type="button"
                  aria-expanded={outputOpen}
                  onClick={() => {
                    setOutputOpen((open) => !open);
                  }}
                  className="inline-flex min-h-11 shrink-0 items-center gap-1.5 font-mono transition-colors hover:text-[var(--core-fg)] sm:min-h-8"
                >
                  <TerminalIcon
                    className="h-3.5 w-3.5 shrink-0 text-[var(--core-accent)]"
                    aria-hidden="true"
                  />
                  <span className="whitespace-nowrap">
                    {outputOpen ? (
                      "Hide output"
                    ) : (
                      <>
                        Live output
                        {runDetail && (
                          <span className="hidden sm:inline">
                            {" "}
                            ({runDetail.run.status.replace("_", " ")})
                          </span>
                        )}
                      </>
                    )}
                  </span>
                  {isAnyRunActive && (
                    <span
                      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--core-accent)]"
                      aria-hidden="true"
                    />
                  )}
                </button>
              </div>

              {/* Collapsible Presets, Runtime, Provider Pinning, and BYOK */}
              {optionsOpen && (
                <div
                  aria-label="Run options"
                  className="mt-3 flex flex-col gap-3 rounded-[8px] border border-[var(--core-line)] bg-[var(--core-surface)] p-3.5 text-[13px]"
                >
                  <div className="flex flex-col gap-1.5">
                    <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                      Command presets
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {COMMAND_PRESETS.map((preset) => {
                        const active = command === preset.command;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-pressed={active}
                            onClick={() => {
                              setCommand(preset.command);
                              setRuntime(preset.runtime);
                              setRunError(null);
                            }}
                            className={`min-h-11 rounded-[5px] border px-2.5 text-[12px] font-medium transition-colors sm:min-h-8 ${
                              active
                                ? "border-[var(--core-segment-active-border)] bg-[var(--core-segment-active-bg)] text-[var(--core-accent)]"
                                : "border-[var(--core-line)] bg-background text-[var(--core-fg)] hover:opacity-80"
                            }`}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="flex flex-col gap-1.5">
                      <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                        Provider pin
                      </span>
                      <Select
                        items={selectItems}
                        value={selectedTarget}
                        onValueChange={(value) => {
                          if (value) {
                            setSelectedTarget(value);
                            setSubmittedRunId(null);
                          }
                        }}
                        disabled={!providers || providers.length === 0}
                      >
                        <SelectTrigger
                          aria-label="Select sandbox routing target"
                          className="min-h-9 w-full rounded-[5px] border-[var(--core-line)] bg-background text-[13px]"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent alignItemWithTrigger={false}>
                          <SelectGroup>
                            {selectItems.map((item) => (
                              <SelectItem
                                key={item.value}
                                value={item.value}
                                disabled={item.disabled}
                              >
                                {item.label}
                              </SelectItem>
                            ))}
                          </SelectGroup>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                        Runtime
                      </span>
                      <div
                        className="core-segment"
                        role="group"
                        aria-label="Command runtime"
                      >
                        {RUNTIMES.map((rt) => (
                          <button
                            key={rt}
                            type="button"
                            aria-pressed={runtime === rt}
                            onClick={() => {
                              setRuntime(rt);
                            }}
                          >
                            {rt}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-t border-[var(--core-line)] pt-2.5 text-[12px] text-[var(--core-mute)]">
                    <div className="flex flex-wrap items-center gap-2">
                      {routePreview?.providerId ? (
                        <span>
                          {routePreview.reason} · Boot ~
                          {routePreview.expectedBootMs}ms ·{" "}
                          {formatUsd(routePreview.estimatedCostUsd)}
                        </span>
                      ) : routePreview ? (
                        <span style={{ color: "var(--status-err)" }}>
                          {routePreview.reason}
                        </span>
                      ) : (
                        <span>Loading route details…</span>
                      )}
                    </div>

                    <button
                      type="button"
                      onPointerEnter={() => {
                        onPrefetchByok?.();
                      }}
                      onFocus={() => {
                        onPrefetchByok?.();
                      }}
                      onClick={onOpenByok}
                      className="inline-flex items-center gap-1 font-medium text-[var(--core-accent)] underline underline-offset-4 hover:opacity-80"
                    >
                      <KeyRoundIcon
                        className="h-3.5 w-3.5"
                        aria-hidden="true"
                      />
                      <span>
                        {byokProviders.length > 0
                          ? `BYOK (${byokProviders.join(", ")})`
                          : "Configure BYOK keys"}
                      </span>
                    </button>
                  </div>
                </div>
              )}

              {/* Collapsible / Auto-opening Live Sandbox Output Stream */}
              {outputOpen && (
                <div
                  aria-label="Live sandbox output"
                  className="mt-3 overflow-hidden rounded-[8px] border border-white/10"
                  style={{
                    backgroundColor: "var(--terminal-bg)",
                    color: "var(--terminal-fg)",
                  }}
                >
                  <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-3.5 py-2 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2">
                      {runDetail ? (
                        <>
                          <span className="font-mono font-semibold">
                            {runDetail.run.selectedProvider ??
                              runDetail.run.pinnedProvider ??
                              "auto"}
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
                            Boot {runDetail.run.bootMs}ms / Exec{" "}
                            {runDetail.run.execMs}ms ·{" "}
                            {formatUsd(runDetail.run.costUsd)}
                          </span>
                        </>
                      ) : (
                        <span style={{ color: "var(--terminal-muted)" }}>
                          Live terminal stream
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {runDetail &&
                        isActiveRunStatus(runDetail.run.status) &&
                        runDetail.run.isOwner && (
                        <button
                          type="button"
                          disabled={killing}
                          onClick={() => {
                            void handleKillActiveRun(runDetail.run._id);
                          }}
                          className="inline-flex min-h-11 items-center gap-1 rounded-[4px] border border-[var(--terminal-err)] px-2.5 text-[12px] font-semibold text-[var(--terminal-err)] transition-colors hover:bg-[var(--terminal-err)]/15 sm:min-h-7"
                        >
                          <OctagonXIcon
                            className="h-3.5 w-3.5"
                            aria-hidden="true"
                          />
                          <span>{killing ? "Killing..." : "Kill run"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onPointerEnter={() => {
                          onPrefetchView?.("console");
                        }}
                        onFocus={() => {
                          onPrefetchView?.("console");
                        }}
                        onClick={() => {
                          onNavigate("console");
                        }}
                        className="inline-flex min-h-11 items-center gap-1 rounded-[4px] border border-white/20 px-2.5 text-[12px] text-[var(--terminal-fg)] transition-colors hover:border-white/40 hover:bg-white/10 sm:min-h-7"
                      >
                        <span>Console</span>
                        <ArrowUpRightIcon
                          className="h-3 w-3"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </div>

                  {killError && (
                    <div
                      className="border-b border-white/10 px-3.5 py-2 text-[12px]"
                      style={{ color: "var(--terminal-err)" }}
                    >
                      {killError}
                    </div>
                  )}

                  <div className="log-stream-container min-h-28 max-h-48 overflow-y-auto px-3.5 py-2.5 font-mono text-[12px] leading-relaxed">
                    {runs === undefined ? (
                      <div className="flex flex-col gap-2">
                        <Skeleton className="h-3.5 w-3/4 bg-white/15" />
                        <Skeleton className="h-3.5 w-1/2 bg-white/15" />
                      </div>
                    ) : !activeRunId ? (
                      <div style={{ color: "var(--terminal-muted)" }}>
                        Ready to execute. Press Run above to stream live stdout
                        and stderr.
                      </div>
                    ) : runDetail === undefined ? (
                      <div style={{ color: "var(--terminal-muted)" }}>
                        Connecting to live run stream…
                      </div>
                    ) : runDetail === null ? (
                      <div style={{ color: "var(--terminal-muted)" }}>
                        Selected run record is no longer available.
                      </div>
                    ) : runDetail.logs.length === 0 ? (
                      <div style={{ color: "var(--terminal-muted)" }}>
                        Waiting for sandbox output…
                      </div>
                    ) : (
                      runDetail.logs.map((entry) => (
                        <div
                          key={entry._id}
                          className="flex gap-2.5 py-0.5 break-words"
                          style={{ color: logStreamColor(entry.stream) }}
                        >
                          <span
                            className="shrink-0"
                            style={{ color: "var(--terminal-muted)" }}
                          >
                            [{entry.stream}]
                          </span>
                          <span className="whitespace-pre-wrap">
                            {entry.text}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="core-sculpture">
            <CoreSculptureCanvas
              activeLayer={activePolicyMeta.layer}
              isRunning={isSubmittedRunActive || submitting}
              runPulseKey={runPulseKey}
              theme={theme}
            />
            <span className="core-cross core-cross-tl" aria-hidden="true">
              +
            </span>
            <span className="core-cross core-cross-tr" aria-hidden="true">
              +
            </span>
            <div className="core-fig">
              <span>Fig. 01 &nbsp; / &nbsp; Routing</span>
              <span>{figCaption}</span>
            </div>
          </div>
        </div>

        <div className="core-wrap core-foot">
          <div className="core-insignia tabular-nums">
            <i className="core-live" aria-hidden="true" />
            {providers === undefined ? (
              <>
                <Skeleton className="h-4 w-56" />
                <span className="sr-only">Loading fleet status</span>
              </>
            ) : (
              <span>{heroFootStatus}</span>
            )}
          </div>
          <button
            type="button"
            onPointerEnter={() => {
              onPrefetchView?.("routing");
            }}
            onFocus={() => {
              onPrefetchView?.("routing");
            }}
            onClick={() => {
              onNavigate("routing");
            }}
            className="inline-flex min-h-10 items-center gap-1.5 font-mono text-[13px] font-medium text-[var(--core-accent)] transition-opacity duration-150 hover:opacity-75"
          >
            <span>TypeScript quickstart</span>
            <ArrowUpRightIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      </section>

      {/* Band 2: Live Fleet & Failover Telemetry */}
      <section
        id="providers"
        aria-label="Mission Control and provider fleet"
        className="border-b border-[var(--core-line)]"
      >
        <div className="core-wrap grid grid-cols-1 gap-10 py-16 lg:grid-cols-12 lg:items-start lg:py-20">
          <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
            <div className="core-kicker mb-0">01 / Fleet &amp; leases</div>
            <h2 className="font-display text-3xl leading-[1.06] font-[550] tracking-[-0.04em] [text-wrap:balance] text-[var(--core-fg)] sm:text-4xl">
              Live fleet telemetry and lease accounting
            </h2>
            <p className="text-[15px] leading-relaxed text-[var(--core-mute)]">
              Inspect active runs alongside attempt trails, two-failure cooldown
              circuit breakers, daily shared spend caps, and tracked sandbox
              leases inside Mission Control&apos;s persistent two-pane layout.
            </p>
            <div className="flex flex-wrap gap-3 pt-1">
              <button
                type="button"
                className="core-cta"
                onPointerEnter={() => {
                  onPrefetchView?.("console");
                }}
                onFocus={() => {
                  onPrefetchView?.("console");
                }}
                onClick={() => {
                  onNavigate("console");
                }}
              >
                <span>Open Mission Control</span>
                <ArrowUpRightIcon className="h-4 w-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onPointerEnter={() => {
                  onPrefetchByok?.();
                }}
                onFocus={() => {
                  onPrefetchByok?.();
                }}
                onClick={onOpenByok}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-[6px] border border-[var(--core-line)] px-4 text-[14px] font-[540] text-[var(--core-fg)] transition-opacity hover:opacity-75"
              >
                <KeyRoundIcon
                  className="h-4 w-4 text-[var(--core-accent)]"
                  aria-hidden="true"
                />
                <span>Session BYOK keys</span>
              </button>
            </div>
          </div>

          <div className="min-w-0 overflow-hidden rounded-[8px] border border-[var(--core-line)] bg-[var(--core-surface)] lg:col-span-7">
            <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-b border-[var(--core-line)] px-4 py-3">
              <h3 className="font-mono text-[12px] font-bold tracking-[0.08em] text-[var(--core-accent)] uppercase">
                Provider fleet
              </h3>
              {budgetStatus === undefined ? (
                <Skeleton className="h-4 w-44" />
              ) : (
                <span className="font-mono text-[12px] text-[var(--core-mute)]">
                  Daily shared budget:{" "}
                  <strong className="font-semibold text-[var(--core-fg)]">
                    ${budgetStatus.spentUsd.toFixed(4)}
                  </strong>{" "}
                  / ${budgetStatus.capUsd.toFixed(2)}
                </span>
              )}
            </div>

            {providers === undefined ? (
              <div className="divide-y divide-[var(--core-line)]">
                {[0, 1, 2, 3].map((slot) => (
                  <div
                    key={slot}
                    className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-3"
                  >
                    <Skeleton className="h-5 w-36" />
                    <Skeleton className="h-4 w-48" />
                  </div>
                ))}
              </div>
            ) : providers.length === 0 ? (
              <EmptyState
                title="No providers configured"
                description="Seed shared deployment credentials or enter Session BYOK keys to execute commands across cloud sandboxes."
                actionLabel="Session BYOK keys"
                onAction={onOpenByok}
                className="flex flex-col items-start gap-2 px-4 py-5"
              />
            ) : (
              <div className="divide-y divide-[var(--core-line)]">
                {providers.map((provider) => {
                  const hasByok = isByokTarget(
                    provider.providerId,
                    byokProviders,
                  );
                  return (
                    <div
                      key={provider._id}
                      className="tabular-nums flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 px-4 py-3 text-sm"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[var(--core-fg)]">
                          {provider.name}
                        </span>
                        <span className="font-mono text-[12px] text-[var(--core-mute)]">
                          Cloud
                        </span>
                      </div>

                      <div className="flex flex-wrap items-center gap-4 font-mono text-[12px]">
                        <span className="text-[var(--core-mute)]">
                          Boot {provider.medianBootMs}ms · $
                          {provider.hourlyUsd.toFixed(4)}/hr
                        </span>
                        <span
                          className="font-semibold capitalize"
                          style={{
                            color: providerStatusColor(
                              hasByok && provider.status === "unconfigured"
                                ? "healthy"
                                : provider.status,
                            ),
                          }}
                        >
                          {hasByok
                            ? provider.status === "unconfigured"
                              ? "Ready (BYOK)"
                              : `${provider.status} (BYOK)`
                            : provider.status}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="tabular-nums flex flex-wrap items-center justify-between gap-3 border-t border-[var(--core-line)] bg-background/60 px-4 py-3 font-mono text-[12px] text-[var(--core-mute)]">
              {leaseSummary === undefined ? (
                <Skeleton className="h-4 w-64" />
              ) : (
                <>
                  <span>Tracked sandbox leases</span>
                  <div className="flex flex-wrap items-center gap-4 text-[var(--core-fg)]">
                    <span>Active: {leaseSummary.active}</span>
                    <span>Released: {leaseSummary.released}</span>
                    <span>Killed: {leaseSummary.killed}</span>
                    <span>Reaped: {leaseSummary.reaped}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Band 3: Side-by-Side Benchmarking */}
      <section
        id="race"
        aria-label="Race Playground benchmarks"
        className="border-b border-[var(--core-line)]"
      >
        <div className="core-wrap grid grid-cols-1 gap-10 py-16 lg:grid-cols-12 lg:items-start lg:py-20">
          <div className="order-2 min-w-0 overflow-hidden rounded-[8px] border border-[var(--core-line)] bg-[var(--core-surface)] lg:order-1 lg:col-span-7">
            <div className="tabular-nums flex items-center justify-between gap-2 border-b border-[var(--core-line)] px-4 py-3">
              <h3 className="font-mono text-[12px] font-bold tracking-[0.08em] text-[var(--core-accent)] uppercase">
                Curated race workloads
              </h3>
              <span className="font-mono text-[12px] text-[var(--core-mute)]">
                {RACE_PRESETS.length} presets
              </span>
            </div>

            <div className="divide-y divide-[var(--core-line)]">
              {RACE_PRESETS.map((preset) => (
                <div
                  key={preset.id}
                  className="flex min-w-0 flex-col gap-1 px-4 py-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-[var(--core-fg)]">
                      {preset.label}
                    </span>
                    <span className="font-mono text-[12px] text-[var(--core-accent)]">
                      {preset.runtime}
                    </span>
                  </div>
                  <p className="text-[13px] text-[var(--core-mute)]">
                    {preset.description}
                  </p>
                  <code className="block w-full truncate font-mono text-[12px] text-[var(--core-fg)]/85">
                    $ {preset.command}
                  </code>
                </div>
              ))}
            </div>

            <div className="tabular-nums flex min-h-[45px] flex-wrap items-center justify-between gap-2 border-t border-[var(--core-line)] bg-background/60 px-4 py-3 font-mono text-[12px]">
              {latestRaces === undefined ? (
                <Skeleton className="h-4 w-72" />
              ) : latestRace ? (
                <>
                  <span className="text-[var(--core-mute)]">
                    Latest race:{" "}
                    <strong className="font-semibold capitalize text-[var(--core-fg)]">
                      {latestRace.status}
                    </strong>{" "}
                    ({latestRace.completedCount}/{latestRace.totalCount}{" "}
                    finished)
                  </span>
                  <div className="flex flex-wrap items-center gap-3 text-[var(--core-fg)]">
                    {latestRace.fastestProviderId && (
                      <span>Fastest: {latestRace.fastestProviderId}</span>
                    )}
                    {latestRace.cheapestProviderId && (
                      <span>Cheapest: {latestRace.cheapestProviderId}</span>
                    )}
                  </div>
                </>
              ) : (
                <span className="text-[var(--core-mute)]">
                  No races recorded yet. Launch a race to compare cold boots and
                  runtime side by side.
                </span>
              )}
            </div>
          </div>

          <div className="order-1 flex min-w-0 flex-col gap-4 lg:order-2 lg:col-span-5">
            <div className="core-kicker mb-0">02 / Benchmarking</div>
            <h2 className="font-display text-3xl leading-[1.06] font-[550] tracking-[-0.04em] [text-wrap:balance] text-[var(--core-fg)] sm:text-4xl">
              Compare cold boots side by side
            </h2>
            <p className="text-[15px] leading-relaxed text-[var(--core-mute)]">
              Dispatch identical commands across Daytona, Blaxel, InstaBox, and
              Boxd concurrently. Compare stacked boot and execution latency
              bars alongside cost, then promote the winner straight into your
              routing policy.
            </p>
            <div className="pt-1">
              <button
                type="button"
                onPointerEnter={() => {
                  onPrefetchView?.("race");
                }}
                onFocus={() => {
                  onPrefetchView?.("race");
                }}
                onClick={() => {
                  onNavigate("race");
                }}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-[6px] border border-[var(--core-line)] px-4 text-[14px] font-[540] text-[var(--core-fg)] transition-opacity hover:opacity-75"
              >
                <span>Open Race Playground</span>
                <ArrowUpRightIcon
                  className="h-4 w-4 text-[var(--core-accent)]"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Band 4: Connected TypeScript SDK and HTTP API */}
      <section
        id="sdk"
        aria-label="Connected TypeScript SDK and HTTP API"
      >
        <div className="core-wrap grid grid-cols-1 gap-10 py-16 lg:grid-cols-12 lg:items-start lg:py-20">
          <div className="flex min-w-0 flex-col gap-4 lg:col-span-5">
            <div className="core-kicker mb-0">03 / TypeScript SDK</div>
            <h2 className="font-display text-3xl leading-[1.06] font-[550] tracking-[-0.04em] [text-wrap:balance] text-[var(--core-fg)] sm:text-4xl">
              One TypeScript SDK into the same live ledger
            </h2>
            <p className="text-[15px] leading-relaxed text-[var(--core-mute)]">
              Mint SHA-256 hashed API keys and stream agent workloads over HTTPS
              into the identical Convex routing table, idempotency cache, and
              Mission Control inspector.
            </p>

            <div className="border-t border-[var(--core-line)] pt-2">
              <ul className="divide-y divide-[var(--core-line)]">
                {HTTP_ENDPOINTS.map((endpoint) => (
                  <li
                    key={`${endpoint.method}-${endpoint.path}`}
                    className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-2 text-[13px]"
                  >
                    <code className="font-mono font-medium text-[var(--core-fg)]">
                      {endpoint.method} {endpoint.path}
                    </code>
                    <span className="text-[var(--core-mute)]">
                      {endpoint.summary}
                    </span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="pt-1">
              <button
                type="button"
                onPointerEnter={() => {
                  onPrefetchView?.("routing");
                }}
                onFocus={() => {
                  onPrefetchView?.("routing");
                }}
                onClick={() => {
                  onNavigate("routing");
                }}
                className="inline-flex min-h-[42px] items-center justify-center gap-2 rounded-[6px] border border-[var(--core-line)] px-4 text-[14px] font-[540] text-[var(--core-fg)] transition-opacity hover:opacity-75"
              >
                <span>Open Routing &amp; SDK</span>
                <ArrowUpRightIcon
                  className="h-4 w-4 text-[var(--core-accent)]"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>

          <div
            className="min-w-0 overflow-hidden rounded-[8px] border border-white/10 lg:col-span-7"
            style={{
              backgroundColor: "var(--terminal-bg)",
              color: "var(--terminal-fg)",
            }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 px-4 py-2.5">
              <span className="font-mono text-[13px] font-medium">
                @kubik/sdk quickstart
              </span>
              <button
                type="button"
                onClick={() => {
                  void handleCopySdkSnippet();
                }}
                className="inline-flex min-h-9 items-center gap-1.5 rounded-[5px] border border-white/25 bg-transparent px-3 text-[13px] text-[var(--terminal-fg)] transition-colors hover:border-white/45 hover:bg-white/10"
              >
                {copiedSdk ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedSdk ? "Copied" : "Copy snippet"}</span>
              </button>
            </div>

            {copyError && (
              <div
                className="border-b border-white/10 px-4 py-2 text-[13px]"
                style={{ color: "var(--terminal-err)" }}
              >
                {copyError}
              </div>
            )}

            <pre className="overflow-x-auto p-4 font-mono text-[13px] leading-relaxed">
              <code>{sdkSnippet}</code>
            </pre>
          </div>
        </div>
      </section>
    </main>
  );
}
