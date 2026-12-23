import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { ArrowUpRightIcon, CoinsIcon, TrophyIcon } from "lucide-react";
import { useConvex, useMutation, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import {
  EmptyState,
  InlineRefreshingHint,
  RaceLanesSkeleton,
  RecentRacesSkeleton,
  SectionErrorBoundary,
} from "@/components/AsyncStates";
import { SandboxSizeSelect } from "@/components/SandboxSizeSelect";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  getActiveByokProviders,
  type SessionByokCredentials,
} from "@/lib/byok";
import { useOwnerSecret } from "@/lib/owner";
import { submitFormOnModEnter } from "@/lib/keyboard";
import { formatMs } from "@/lib/numberFormat";
import {
  formatPolicyLabel,
  formatProviderName,
  type RoutingStrategy,
} from "@/lib/routingLabels";
import {
  RACE_PRESETS,
  type PresetRuntime,
  type RacePreset,
} from "@/lib/presets";
import {
  formatProviderStatusLabel,
  formatUsd,
  getRaceProviderDisabledReason,
  isActiveRunStatus,
  leaseStatusColor,
  MAX_RACE_PROVIDERS,
  MIN_RACE_PROVIDERS,
  runStatusColor,
} from "@/lib/runDisplay";
import {
  buildSharedSizeItems,
  formatResources,
  formatSubmitError,
  raceLaneSizeBlockReason,
  sizeArgs,
  type SizeChoice,
} from "@/lib/sandboxSizes";
import {
  readInitialSearch,
  usePopStateSearch,
  writeSearch,
} from "@/lib/urlHistory";
import {
  parseRaceSearch,
  raceSearchUpdates,
  resolveSelection,
} from "@/lib/urlState";
import { useIdLookup } from "@/lib/useIdLookup";
import { useStableQuery } from "@/lib/useStableQuery";
import { LogPane } from "./LogPane";

type ProviderId = Doc<"providers">["providerId"];
type RaceStatus = "running" | "completed" | "failed";

export interface RacePlaygroundProps {
  byokCredentials: SessionByokCredentials;
}

function raceStatusColor(status: RaceStatus): string {
  switch (status) {
    case "completed":
      return "var(--status-ok)";
    case "running":
      return "var(--status-warn)";
    case "failed":
      return "var(--status-err)";
  }
}

export function RacePlayground({ byokCredentials }: RacePlaygroundProps) {
  const providerLimitHintId = useId();
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const recentRacesStripRef = useRef<HTMLDivElement | null>(null);
  const [recentStripScroll, setRecentStripScroll] = useState({
    canLeft: false,
    canRight: false,
  });
  const ownerSecret = useOwnerSecret();
  const [todayKey] = useState(() => new Date().toISOString().slice(0, 10));
  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  const providers = useQuery(api.providers.listProviders, { ownerSecret });
  const recentRaces = useQuery(api.races.listRaces, { limit: 12, ownerSecret });
  const routingPolicy = useQuery(api.routing.getRoutingPolicy, { ownerSecret });
  const budgetStatus = useQuery(api.guardrails.getBudgetStatus, {
    dayKey: todayKey,
  });
  const { data: routePreview } = useStableQuery(api.routing.getRoutePreview, {
    byokProviders,
    dayKey: todayKey,
    ownerSecret,
  });

  const submitRace = useMutation(api.races.submitRace);
  const promoteRacePolicy = useMutation(api.races.promoteRacePolicy);

  const [command, setCommand] = useState<string>(RACE_PRESETS[0].command);
  const [runtime, setRuntime] = useState<PresetRuntime>(
    RACE_PRESETS[0].runtime,
  );
  const [presetId, setPresetId] = useState<string | null>(RACE_PRESETS[0].id);
  const [manualProviders, setManualProviders] = useState<ProviderId[] | null>(
    null,
  );
  // Starts from a shared `/race?race=<id>` link, then follows clicks.
  const [manualRaceId, setManualRaceId] = useState<Id<"races"> | null>(
    () => parseRaceSearch(readInitialSearch()) as Id<"races"> | null,
  );
  const [raceSize, setRaceSize] = useState<SizeChoice>("default");
  const raceSizeItems = buildSharedSizeItems();
  const raceSizeArg = sizeArgs(raceSize).size;

  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [promotingStrategy, setPromotingStrategy] =
    useState<RoutingStrategy | null>(null);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  const [promotionNotice, setPromotionNotice] = useState<{
    raceId: Id<"races">;
    message: string;
  } | null>(null);

  const configuredProviderIds = useMemo<ProviderId[]>(() => {
    if (!providers) return [];
    const budgetTripped = Boolean(budgetStatus?.tripped);
    return providers
      .filter(
        (provider) =>
          provider.status !== "unconfigured" &&
          !(budgetTripped && provider.kind === "real") &&
          raceLaneSizeBlockReason(provider.providerId, raceSizeArg) === null,
      )
      .map((provider) => provider.providerId);
  }, [providers, budgetStatus?.tripped, raceSizeArg]);

  const providersById = useMemo(() => {
    const map = new Map<ProviderId, Doc<"providers">>();
    if (!providers) return map;
    for (const provider of providers) {
      map.set(provider.providerId, provider);
    }
    return map;
  }, [providers]);

  const selectedProviders = useMemo<ProviderId[]>(() => {
    const validSet = new Set(configuredProviderIds);
    if (manualProviders === null) {
      return configuredProviderIds.slice(0, MAX_RACE_PROVIDERS);
    }
    return manualProviders
      .filter((id) => validSet.has(id))
      .slice(0, MAX_RACE_PROVIDERS);
  }, [configuredProviderIds, manualProviders]);

  // A Race id that is not in Recent races (an older shared link) is checked
  // once with getRaceDetail; unknown or hidden ids fall back to the latest.
  const convex = useConvex();
  const raceFeedIds = useMemo(
    () => recentRaces?.map((item) => item.race._id),
    [recentRaces],
  );
  const raceLookup = useIdLookup(
    manualRaceId,
    manualRaceId !== null &&
      raceFeedIds !== undefined &&
      !raceFeedIds.includes(manualRaceId),
    (id) =>
      convex.query(api.races.getRaceDetail, {
        raceId: id as Id<"races">,
        ownerSecret,
      }),
  );
  const raceSelection = resolveSelection(manualRaceId, raceFeedIds, raceLookup);
  if (raceSelection.stale) setManualRaceId(null);
  const activeRaceId = raceSelection.activeId;

  // Keep `?race=` on the Race being shown (replace, so picks add no history).
  useEffect(() => {
    if (raceSelection.pending || raceSelection.stale) return;
    writeSearch("race", raceSearchUpdates(activeRaceId), "replace");
  }, [activeRaceId, raceSelection.pending, raceSelection.stale]);

  usePopStateSearch("race", (search) => {
    setManualRaceId(parseRaceSearch(search) as Id<"races"> | null);
  });

  const {
    data: detail,
    isInitialLoading: detailLoading,
    isRefreshing: detailRefreshing,
  } = useStableQuery(
    api.races.getRaceDetail,
    activeRaceId ? { raceId: activeRaceId, ownerSecret } : "skip",
  );

  const activePreset =
    presetId !== null
      ? (RACE_PRESETS.find(
          (preset) => preset.id === presetId && preset.command === command,
        ) ?? null)
      : null;

  function handleSelectPreset(preset: RacePreset) {
    setCommand(preset.command);
    setRuntime(preset.runtime);
    setPresetId(preset.id);
    setErrorMessage(null);
    if (
      selectedProviders.length < MIN_RACE_PROVIDERS ||
      selectedProviders.length > MAX_RACE_PROVIDERS
    ) {
      setManualProviders(
        configuredProviderIds.length > 0
          ? configuredProviderIds.slice(0, MAX_RACE_PROVIDERS)
          : null,
      );
    }
  }

  function handleToggleProvider(providerId: ProviderId) {
    setErrorMessage(null);
    const isSelected = selectedProviders.includes(providerId);
    if (isSelected) {
      setManualProviders(
        selectedProviders.filter((item) => item !== providerId),
      );
      return;
    }
    if (selectedProviders.length >= MAX_RACE_PROVIDERS) {
      return;
    }
    const nextSet = new Set([...selectedProviders, providerId]);
    setManualProviders(
      configuredProviderIds
        .filter((id) => nextSet.has(id))
        .slice(0, MAX_RACE_PROVIDERS),
    );
  }

  async function handleLaunchRace(event: FormEvent) {
    event.preventDefault();
    const cleanCommand = command.trim();
    if (!cleanCommand) {
      setErrorMessage("Enter a command before launching a race.");
      commandInputRef.current?.focus();
      return;
    }
    if (
      selectedProviders.length < MIN_RACE_PROVIDERS ||
      selectedProviders.length > MAX_RACE_PROVIDERS
    ) {
      setErrorMessage(
        `Select between ${MIN_RACE_PROVIDERS} and ${MAX_RACE_PROVIDERS} configured Providers.`,
      );
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    setPromoteError(null);
    try {
      const nextRaceId = await submitRace({
        command: cleanCommand,
        runtime,
        providerIds: selectedProviders,
        ...sizeArgs(raceSize),
        presetId: activePreset ? activePreset.id : null,
        ownerSecret,
      });
      setManualRaceId(nextRaceId);
    } catch (error) {
      setErrorMessage(
        formatSubmitError(error, "Failed to launch race. Try again."),
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handlePromotePolicy(
    raceId: Id<"races">,
    strategy: RoutingStrategy,
  ) {
    setPromotingStrategy(strategy);
    setPromoteError(null);
    try {
      const updated = await promoteRacePolicy({
        raceId,
        strategy,
        ownerSecret,
      });
      const policyLabel = formatPolicyLabel(updated.strategy);
      const chainSuffix =
        updated.strategy === "failover_chain"
          ? ` (${updated.chain.map(formatProviderName).join(" -> ")})`
          : "";
      setPromotionNotice({
        raceId,
        message: `Routing Policy set to ${policyLabel}${chainSuffix}.`,
      });
    } catch (error) {
      setPromoteError(
        error instanceof Error
          ? error.message
          : "Failed to promote race policy. Try again.",
      );
    } finally {
      setPromotingStrategy(null);
    }
  }

  const maxTotalMs = detail
    ? Math.max(
        1,
        ...detail.lanes.map((lane) => lane.run.bootMs + lane.run.execMs),
      )
    : 1;

  const recentRacesCount = recentRaces?.length ?? 0;

  useEffect(() => {
    const el = recentRacesStripRef.current;
    if (!el) return;

    function updateScrollCue() {
      const node = recentRacesStripRef.current;
      if (!node) return;
      const canLeft = node.scrollLeft > 4;
      const canRight =
        node.scrollLeft + node.clientWidth < node.scrollWidth - 4;
      setRecentStripScroll((prev) =>
        prev.canLeft === canLeft && prev.canRight === canRight
          ? prev
          : { canLeft, canRight },
      );
    }

    updateScrollCue();
    el.addEventListener("scroll", updateScrollCue, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(updateScrollCue);
      observer.observe(el);
    }
    window.addEventListener("resize", updateScrollCue);
    return () => {
      el.removeEventListener("scroll", updateScrollCue);
      observer?.disconnect();
      window.removeEventListener("resize", updateScrollCue);
    };
  }, [recentRacesCount]);

  const hasLimitDisabledProvider =
    selectedProviders.length >= MAX_RACE_PROVIDERS &&
    configuredProviderIds.length > MAX_RACE_PROVIDERS;

  const hasWinnerBadges =
    detail?.status === "completed" &&
    (detail.fastestRunId !== null || detail.cheapestRunId !== null);

  const laneGridCols =
    detail && detail.lanes.length <= 2
      ? "md:grid-cols-2"
      : detail && detail.lanes.length === 3
        ? "md:grid-cols-3"
        : "md:grid-cols-2 xl:grid-cols-4";

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 py-6 sm:py-8"
    >
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
        <div>
          <div className="core-kicker mb-2">02 / Race playground</div>
          <h1 className="core-workspace-h1">Race Playground</h1>
          <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--core-mute)]">
            Run one command on 2 to 4 Providers at once, compare boot time, run
            time and cost, then promote the winner.
          </p>
        </div>
      </div>

      <section aria-label="Race configuration" className="core-panel">
        <div className="core-panel-head">
          <h2 className="core-panel-title">Race configuration</h2>
        </div>

        <div className="flex flex-col gap-4 p-4">
          <div className="flex flex-col gap-2">
            <div
              role="group"
              aria-label="Curated race presets"
              className="flex flex-wrap items-center gap-2"
            >
              {RACE_PRESETS.map((preset) => {
                const active = activePreset?.id === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    className="core-chip-btn"
                    aria-pressed={active}
                    onClick={() => {
                      handleSelectPreset(preset);
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <p className="min-h-5 text-[13px] text-[var(--core-mute)]">
              {activePreset
                ? activePreset.description
                : "Custom command workload"}
            </p>
          </div>

          <div className="flex flex-col gap-2 border-t border-[var(--core-line)] pt-3.5">
            <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
              Sandbox Size
            </span>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
              <div className="w-full sm:w-56">
                <SandboxSizeSelect
                  items={raceSizeItems}
                  value={raceSize}
                  onValueChange={(value) => {
                    setRaceSize(value);
                    setErrorMessage(null);
                  }}
                  ariaLabel="Select Sandbox Size for every lane"
                  disabled={submitting}
                />
              </div>
              <p className="text-[13px] text-[var(--core-mute)]">
                Every lane runs at this size. Providers without it are disabled.
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-2 border-t border-[var(--core-line)] pt-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
                Providers to race
              </span>
              <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
                {selectedProviders.length}/{MAX_RACE_PROVIDERS} selected (
                {MIN_RACE_PROVIDERS} to {MAX_RACE_PROVIDERS} required)
              </span>
            </div>

            {providers === undefined ? (
              <div className="flex flex-wrap items-center gap-2">
                {["w-20", "w-18", "w-22", "w-16"].map((wClass, slot) => (
                  <Skeleton
                    key={slot}
                    className={`h-11 ${wClass} rounded-[5px] sm:h-9`}
                  />
                ))}
              </div>
            ) : providers.length === 0 ? (
              <div className="text-xs text-[var(--core-mute)]">
                No Providers are set up on this deployment. Add your own
                Provider keys (BYOK) to run commands.
              </div>
            ) : (
              <div
                role="group"
                aria-label="Select providers for race"
                className="flex flex-wrap items-center gap-2"
              >
                {providers.map((provider) => {
                  const isUnconfigured = provider.status === "unconfigured";
                  const isBudgetLocked =
                    Boolean(budgetStatus?.tripped) && provider.kind === "real";
                  const sizeBlockReason = raceLaneSizeBlockReason(
                    provider.providerId,
                    raceSizeArg,
                  );
                  const isBlocked =
                    isUnconfigured ||
                    isBudgetLocked ||
                    sizeBlockReason !== null;
                  const isSelected =
                    !isBlocked &&
                    selectedProviders.includes(provider.providerId);
                  const disabledByLimit =
                    !isSelected &&
                    selectedProviders.length >= MAX_RACE_PROVIDERS;
                  const disabledReason = getRaceProviderDisabledReason({
                    isUnconfigured,
                    isBudgetLocked,
                    sizeBlockReason,
                    isSelected,
                    selectedCount: selectedProviders.length,
                  });
                  const statusLabel =
                    provider.status !== "healthy"
                      ? formatProviderStatusLabel(provider.status)
                      : null;

                  return (
                    <button
                      key={provider._id}
                      type="button"
                      className="core-chip-btn"
                      aria-pressed={isSelected}
                      aria-label={
                        disabledReason !== null
                          ? `${provider.name} (${disabledReason})`
                          : statusLabel !== null
                            ? `Toggle ${provider.name} (${statusLabel})`
                            : `Toggle ${provider.name}`
                      }
                      title={disabledReason ?? undefined}
                      aria-describedby={
                        disabledByLimit ? providerLimitHintId : undefined
                      }
                      disabled={isBlocked || disabledByLimit || submitting}
                      onClick={() => {
                        handleToggleProvider(provider.providerId);
                      }}
                    >
                      <span>{provider.name}</span>
                      {isBlocked && disabledReason !== null ? (
                        <span className="font-mono text-[11px]">
                          ({disabledReason})
                        </span>
                      ) : (
                        statusLabel !== null && (
                          <span
                            className="font-mono text-[11px]"
                            style={{ color: "var(--status-warn)" }}
                          >
                            ({statusLabel})
                          </span>
                        )
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            {hasLimitDisabledProvider && (
              <p
                id={providerLimitHintId}
                className="text-xs text-[var(--core-mute)]"
              >
                Deselect a Provider to pick another.
              </p>
            )}

            {providers &&
              providers.length > 0 &&
              selectedProviders.length < MIN_RACE_PROVIDERS && (
                <p className="text-xs text-[var(--core-mute)]">
                  {configuredProviderIds.length < MIN_RACE_PROVIDERS
                    ? raceSizeArg
                      ? `At least ${MIN_RACE_PROVIDERS} configured Providers with the ${raceSizeArg} size are required to launch a race.`
                      : `At least ${MIN_RACE_PROVIDERS} configured Providers are required to launch a race.`
                    : `Select at least ${MIN_RACE_PROVIDERS} Providers to launch a race.`}
                </p>
              )}
          </div>

          <form
            onSubmit={(event) => {
              void handleLaunchRace(event);
            }}
            className="core-prompt"
          >
            <b className="core-prompt-dollar" aria-hidden="true">
              $
            </b>
            <input
              type="text"
              name="raceCommand"
              ref={commandInputRef}
              autoComplete="off"
              spellCheck={false}
              aria-label="Race command"
              value={command}
              onChange={(event) => {
                const nextValue = event.target.value;
                setCommand(nextValue);
                if (presetId !== null) {
                  const current = RACE_PRESETS.find((p) => p.id === presetId);
                  if (!current || current.command !== nextValue) {
                    setPresetId(null);
                  }
                }
                if (errorMessage) setErrorMessage(null);
              }}
              onKeyDown={submitFormOnModEnter}
              placeholder="uname -a && python3 --version && node -v…"
              className="core-prompt-input"
            />

            <button
              type="submit"
              aria-busy={submitting}
              disabled={submitting || !providers || providers.length === 0}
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
              <span>{submitting ? "Launching…" : "Launch race"}</span>
            </button>
          </form>

          {errorMessage && (
            <Alert variant="destructive">
              <AlertDescription>{errorMessage}</AlertDescription>
            </Alert>
          )}
        </div>
      </section>

      {recentRaces === undefined ? (
        <RecentRacesSkeleton />
      ) : recentRaces.length > 0 ? (
        <section aria-label="Recent races" className="core-panel">
          <div className="core-panel-head">
            <h2 className="core-panel-title">Recent races</h2>
            <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
              {recentRaces.length} recorded
              {(recentStripScroll.canLeft || recentStripScroll.canRight) && (
                <span> · Scroll →</span>
              )}
            </span>
          </div>

          <div className="relative">
            {recentStripScroll.canLeft && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 left-0 z-10 w-10 bg-gradient-to-r from-[var(--core-surface)] to-transparent"
              />
            )}
            {recentStripScroll.canRight && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-y-0 right-0 z-10 w-10 bg-gradient-to-l from-[var(--core-surface)] to-transparent"
              />
            )}
            <div
              ref={recentRacesStripRef}
              className="flex gap-2.5 overflow-x-auto overscroll-x-contain p-4"
            >
              {recentRaces.map((item) => {
                const selected = activeRaceId === item.race._id;
                const matchedPreset = item.race.presetId
                  ? RACE_PRESETS.find((p) => p.id === item.race.presetId)
                  : null;
                const title = matchedPreset?.label ?? "Custom race";

                return (
                  <button
                    key={item.race._id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => {
                      setManualRaceId(item.race._id);
                      setPromoteError(null);
                    }}
                    className={`flex min-h-11 w-64 shrink-0 flex-col justify-between gap-1.5 rounded-[6px] border px-3.5 py-2.5 text-left transition-colors ${
                      selected
                        ? "border-[var(--core-segment-active-border)] bg-[var(--core-segment-active-bg)]"
                        : "border-[var(--core-line)] bg-[var(--core-paper)] hover:border-[var(--core-fg)] hover:bg-[var(--core-surface)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span
                        className={`truncate font-semibold ${
                          selected
                            ? "text-[var(--core-accent)]"
                            : "text-[var(--core-fg)]"
                        }`}
                      >
                        {title}
                      </span>
                      <span
                        className="shrink-0 font-mono text-[11px] font-semibold capitalize"
                        style={{ color: raceStatusColor(item.status) }}
                      >
                        {item.status}
                      </span>
                    </div>

                    <div className="tabular-nums flex items-center justify-between gap-2 font-mono text-[11px] text-[var(--core-mute)]">
                      <span className="truncate">{item.race.command}</span>
                      <span className="shrink-0">
                        {item.completedCount}/{item.totalCount} lanes
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

      <SectionErrorBoundary title="Race results unavailable">
        {recentRaces === undefined || detailLoading || raceSelection.pending ? (
          <RaceLanesSkeleton />
        ) : activeRaceId === null ? (
          <section aria-label="Empty race state" className="core-panel">
            <EmptyState
              title="No races recorded yet"
              description="Choose a preset or command above, select 2 to 4 providers, and click Launch race to stream parallel runs side by side."
            />
          </section>
        ) : detail === undefined ? (
          <RaceLanesSkeleton />
        ) : detail === null ? (
          <section aria-label="Missing race state" className="core-panel">
            <EmptyState
              title="Race unavailable"
              description="Selected race record is no longer available. Pick another Race from Recent races."
            />
          </section>
        ) : (
          <section
            aria-label="Parallel race results"
            className="flex flex-col gap-5"
          >
            {/* Lane names are h3 under this h2, ahead of the Promote h2 later in the section. */}
            <h2 className="sr-only">Race results</h2>
            <div className="core-panel flex flex-col justify-between gap-3 px-4 py-3 sm:flex-row sm:items-center">
              <div className="flex flex-wrap items-center gap-2.5 text-xs">
                <span
                  className="font-mono text-sm font-semibold capitalize"
                  style={{ color: raceStatusColor(detail.status) }}
                >
                  {detail.status}
                </span>
                <span className="text-[var(--core-mute)]">·</span>
                <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
                  {detail.completedCount}/{detail.totalCount} lanes completed
                </span>
                <span className="text-[var(--core-mute)]">·</span>
                <span className="font-mono text-[12px] text-[var(--core-mute)]">
                  Runtime: {detail.race.runtime}
                </span>
                <span className="text-[var(--core-mute)]">·</span>
                <span className="font-mono text-[12px] text-[var(--core-mute)]">
                  Size: {detail.race.size ?? "default"}
                </span>
                <InlineRefreshingHint active={detailRefreshing} />
              </div>

              <div className="min-w-0 truncate rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3 py-1.5 font-mono text-[12px] text-[var(--core-fg)]">
                <span
                  className="font-bold text-[var(--core-accent)]"
                  aria-hidden="true"
                >
                  $
                </span>{" "}
                {detail.race.command}
              </div>
            </div>

            {detail.status === "failed" && (
              <Alert variant="destructive">
                <AlertDescription>
                  No lane succeeded in this race. Inspect stderr logs below or
                  test another preset before promoting a policy.
                </AlertDescription>
              </Alert>
            )}

            {detail.lanes.length === 0 ? (
              <div className="core-panel p-6 text-sm text-[var(--core-mute)]">
                Waiting for race lanes to start…
              </div>
            ) : (
              <div className={`grid grid-cols-1 gap-5 ${laneGridCols}`}>
                {detail.lanes.map((lane) => {
                  const providerId =
                    lane.run.selectedProvider ?? lane.run.pinnedProvider;
                  const providerDoc = providerId
                    ? providersById.get(providerId)
                    : undefined;
                  const providerName =
                    providerDoc?.name ?? providerId ?? "unknown";

                  const isFastest =
                    detail.status === "completed" &&
                    detail.fastestRunId === lane.run._id;
                  const isCheapest =
                    detail.status === "completed" &&
                    detail.cheapestRunId === lane.run._id;

                  const totalMs = lane.run.bootMs + lane.run.execMs;
                  const bootWidthPct = Math.min(
                    100,
                    (lane.run.bootMs / maxTotalMs) * 100,
                  );
                  const execWidthPct = Math.min(
                    Math.max(0, 100 - bootWidthPct),
                    (lane.run.execMs / maxTotalMs) * 100,
                  );
                  const lease = lane.leases[0] ?? null;
                  const requestedSize = detail.race.size ?? "default";
                  const laneSize = lane.run.size ?? "default";
                  const showLaneSize = laneSize !== requestedSize;

                  return (
                    <article
                      key={lane.run._id}
                      aria-label={`${providerName} race lane`}
                      className="core-panel flex flex-col"
                    >
                      <div className="core-panel-head" data-nowrap="">
                        <h3 className="min-w-0 truncate text-[15px] font-semibold text-[var(--core-fg)]">
                          {providerName}
                        </h3>
                        <span
                          className="shrink-0 whitespace-nowrap font-mono text-[12px] font-semibold capitalize"
                          style={{ color: runStatusColor(lane.run.status) }}
                        >
                          {lane.run.status.replace("_", " ")}
                        </span>
                      </div>

                      <div className="flex flex-1 flex-col gap-3 p-4">
                        <div className="flex flex-col gap-1.5">
                          <div
                            role="img"
                            aria-label={`${providerName} timing: Boot ${formatMs(lane.run.bootMs)}, Exec ${formatMs(lane.run.execMs)}, Total ${formatMs(totalMs)}`}
                            className="relative h-2.5 w-full overflow-hidden rounded-[4px] border border-[var(--core-line)] bg-[var(--core-paper)]"
                          >
                            <div
                              className="absolute inset-y-0 left-0 w-full origin-left transition-transform duration-300"
                              style={{
                                transform: `scaleX(${Math.max(0, Math.min(1, bootWidthPct / 100))})`,
                                backgroundColor: "var(--status-warn)",
                              }}
                            />
                            <div
                              className="absolute inset-y-0 left-0 w-full origin-left transition-transform duration-300"
                              style={{
                                transform: `translateX(${bootWidthPct}%) scaleX(${Math.max(0, Math.min(1, execWidthPct / 100))})`,
                                backgroundColor: "var(--status-ok)",
                              }}
                            />
                          </div>

                          <div className="tabular-nums flex flex-wrap items-center justify-between gap-x-3 gap-y-1 font-mono text-[12px] text-[var(--core-mute)]">
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className="inline-block size-2 rounded-[1px]"
                                style={{
                                  backgroundColor: "var(--status-warn)",
                                }}
                              />
                              Boot {formatMs(lane.run.bootMs)}
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span
                                aria-hidden="true"
                                className="inline-block size-2 rounded-[1px]"
                                style={{ backgroundColor: "var(--status-ok)" }}
                              />
                              Exec {formatMs(lane.run.execMs)}
                            </span>
                            <span className="font-semibold text-[var(--core-fg)]">
                              Total {formatMs(totalMs)}
                            </span>
                          </div>
                        </div>

                        {hasWinnerBadges && (
                          // Every lane reserves this row so the Exit/Cost rows and output panes line up across lanes.
                          <div className="flex h-5 flex-nowrap items-center gap-1.5">
                            {isFastest && (
                              <Badge variant="secondary">
                                <TrophyIcon
                                  data-icon="inline-start"
                                  aria-hidden="true"
                                />
                                Fastest
                              </Badge>
                            )}
                            {isCheapest && (
                              <Badge variant="outline">
                                <CoinsIcon
                                  data-icon="inline-start"
                                  aria-hidden="true"
                                />
                                Cheapest
                              </Badge>
                            )}
                          </div>
                        )}

                        <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-y border-[var(--core-line)] py-2 font-mono text-[12px] text-[var(--core-mute)]">
                          <span>Exit: {lane.run.exitCode ?? "pending"}</span>
                          <span>Cost: {formatUsd(lane.run.costUsd)}</span>
                          {showLaneSize && (
                            <span>
                              Size:{" "}
                              {lane.run.resources
                                ? formatResources(lane.run.resources)
                                : laneSize}
                            </span>
                          )}
                          <span>
                            Lease:{" "}
                            <span
                              className="font-semibold capitalize"
                              style={{
                                color: lease
                                  ? leaseStatusColor(lease.status)
                                  : "var(--core-mute)",
                              }}
                            >
                              {lease ? lease.status : "pending"}
                            </span>
                          </span>
                        </div>

                        {lane.run.errorMessage && (
                          <p
                            className="text-xs break-words"
                            style={{ color: "var(--status-err)" }}
                          >
                            {lane.run.errorMessage}
                          </p>
                        )}

                        <div className="core-terminal flex flex-1 flex-col">
                          <div className="core-term-head">
                            <span
                              className="font-mono text-[11px] font-medium"
                              style={{ color: "var(--terminal-muted)" }}
                            >
                              Output
                            </span>
                            <span
                              className="tabular-nums font-mono text-[11px]"
                              style={{ color: "var(--terminal-muted)" }}
                            >
                              {lane.logs.length} chunks
                            </span>
                          </div>

                          <LogPane
                            logs={lane.logs}
                            ariaLabel={`${providerName} streaming logs`}
                            rowGapClassName="gap-2.5"
                            className={`${isActiveRunStatus(lane.run.status) ? "min-h-48 " : ""}max-h-80 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3 font-mono text-[12px] leading-relaxed`}
                            empty={
                              <div style={{ color: "var(--terminal-muted)" }}>
                                Waiting for output…
                              </div>
                            }
                          />
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {detail.status === "completed" && (
              <section
                aria-label="Promote race winner to Routing Policy"
                className="core-panel"
              >
                <div className="core-panel-head">
                  <h2 className="core-panel-title">
                    Promote to Routing Policy
                  </h2>
                  <span className="tabular-nums font-mono text-[12px] text-[var(--core-mute)]">
                    Current:{" "}
                    <strong className="font-semibold text-[var(--core-fg)]">
                      {routingPolicy
                        ? formatPolicyLabel(routingPolicy.strategy)
                        : "loading…"}
                    </strong>
                    {" · "}Route Preview:{" "}
                    <strong className="font-semibold text-[var(--core-accent)]">
                      {routePreview === undefined
                        ? "loading…"
                        : (routePreview.providerName ?? "none")}
                    </strong>
                  </span>
                </div>

                <div className="flex flex-col gap-3 p-4">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <button
                      type="button"
                      className="core-btn-secondary"
                      disabled={promotingStrategy !== null}
                      onClick={() => {
                        void handlePromotePolicy(detail.race._id, "fastest");
                      }}
                    >
                      <TrophyIcon
                        className="h-4 w-4 text-[var(--core-accent)]"
                        aria-hidden="true"
                      />
                      <span>
                        {promotingStrategy === "fastest"
                          ? "Promoting…"
                          : "Promote fastest"}
                      </span>
                    </button>

                    <button
                      type="button"
                      className="core-btn-secondary"
                      disabled={promotingStrategy !== null}
                      onClick={() => {
                        void handlePromotePolicy(detail.race._id, "cheapest");
                      }}
                    >
                      <CoinsIcon
                        className="h-4 w-4 text-[var(--core-accent)]"
                        aria-hidden="true"
                      />
                      <span>
                        {promotingStrategy === "cheapest"
                          ? "Promoting…"
                          : "Promote cheapest"}
                      </span>
                    </button>

                    <button
                      type="button"
                      className="core-cta"
                      disabled={promotingStrategy !== null}
                      onClick={() => {
                        void handlePromotePolicy(
                          detail.race._id,
                          "failover_chain",
                        );
                      }}
                    >
                      <ArrowUpRightIcon
                        className="h-4 w-4"
                        aria-hidden="true"
                      />
                      <span>
                        {promotingStrategy === "failover_chain"
                          ? "Promoting…"
                          : "Promote winning chain"}
                      </span>
                    </button>
                  </div>

                  {promoteError && (
                    <Alert variant="destructive">
                      <AlertDescription>{promoteError}</AlertDescription>
                    </Alert>
                  )}

                  {promotionNotice &&
                    promotionNotice.raceId === detail.race._id && (
                      <Alert>
                        <AlertDescription className="text-[var(--core-fg)]">
                          {promotionNotice.message}
                        </AlertDescription>
                      </Alert>
                    )}
                </div>
              </section>
            )}
          </section>
        )}
      </SectionErrorBoundary>
    </main>
  );
}
