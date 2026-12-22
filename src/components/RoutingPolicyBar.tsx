import { useId, useState } from "react";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DollarSignIcon,
  ListOrderedIcon,
  ZapIcon,
} from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import {
  InlineRefreshingHint,
  RoutingPolicySkeleton,
} from "@/components/AsyncStates";
import { Input } from "@/components/ui/input";
import {
  formatPolicyLabel,
  formatProviderName,
  getFallbackHint,
  type RoutingStrategy,
} from "@/lib/routingLabels";

type ProviderId = Doc<"providers">["providerId"];

export interface RoutingPolicyView {
  strategy: RoutingStrategy;
  chain: ProviderId[];
  quickFallbackMs: number;
  updatedAt: number;
}

export interface RoutingPolicyBarProps {
  policy: RoutingPolicyView | undefined;
  onUpdatePolicy: (args: {
    strategy: RoutingStrategy;
    chain: ProviderId[];
    quickFallbackMs: number;
  }) => Promise<void>;
}

const MIN_QUICK_FALLBACK_MS = 1_500;
const MAX_QUICK_FALLBACK_MS = 30_000;

const STRATEGY_OPTIONS: ReadonlyArray<{
  value: RoutingStrategy;
  label: string;
  description: string;
}> = [
  {
    value: "failover_chain",
    label: formatPolicyLabel("failover_chain"),
    description:
      "Tries providers in order, failing over on infra errors or boot stalls.",
  },
  {
    value: "fastest",
    label: formatPolicyLabel("fastest"),
    description:
      "Picks the healthy provider with the lowest rolling median latency.",
  },
  {
    value: "cheapest",
    label: formatPolicyLabel("cheapest"),
    description:
      "Picks the lowest estimated USD run cost (ties within 10% broken by speed).",
  },
];

function renderStrategyIcon(strategy: RoutingStrategy) {
  switch (strategy) {
    case "failover_chain":
      return (
        <ListOrderedIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      );
    case "fastest":
      return <ZapIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
    case "cheapest":
      return (
        <DollarSignIcon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      );
  }
}

export function RoutingPolicyBar({
  policy,
  onUpdatePolicy,
}: RoutingPolicyBarProps) {
  const fallbackInputId = useId();
  const applyHintId = useId();
  const [saving, setSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showRangeError, setShowRangeError] = useState(false);
  const [fallbackDraft, setFallbackDraft] = useState<{
    base: number;
    value: string;
  } | null>(null);

  if (policy === undefined) {
    return <RoutingPolicySkeleton />;
  }

  const activeStrategy =
    STRATEGY_OPTIONS.find((item) => item.value === policy.strategy) ??
    STRATEGY_OPTIONS[0];

  const fallbackText =
    fallbackDraft && fallbackDraft.base === policy.quickFallbackMs
      ? fallbackDraft.value
      : String(policy.quickFallbackMs);

  const trimmedFallback = fallbackText.trim();
  const parsedFallback =
    trimmedFallback === "" ? Number.NaN : Number(trimmedFallback);
  const isFallbackValid =
    Number.isInteger(parsedFallback) &&
    parsedFallback >= MIN_QUICK_FALLBACK_MS &&
    parsedFallback <= MAX_QUICK_FALLBACK_MS;
  const isFallbackEdited =
    fallbackDraft !== null &&
    fallbackDraft.base === policy.quickFallbackMs &&
    parsedFallback !== policy.quickFallbackMs;
  const fallbackHint = getFallbackHint({
    saving,
    isValid: isFallbackValid,
    isEdited: isFallbackEdited,
    showRangeError,
    minMs: MIN_QUICK_FALLBACK_MS,
    maxMs: MAX_QUICK_FALLBACK_MS,
  });
  const isRangeErrorShown = fallbackHint?.tone === "error";

  async function commitPolicy(next: {
    strategy: RoutingStrategy;
    chain: ProviderId[];
    quickFallbackMs: number;
  }) {
    setSaving(true);
    setErrorMessage(null);
    try {
      await onUpdatePolicy(next);
      setFallbackDraft(null);
    } catch (error) {
      setErrorMessage(
        error instanceof Error
          ? error.message
          : "Failed to update routing policy.",
      );
    } finally {
      setSaving(false);
    }
  }

  function handleSelectStrategy(strategy: RoutingStrategy) {
    if (!policy || strategy === policy.strategy || saving) return;
    void commitPolicy({
      strategy,
      chain: policy.chain,
      quickFallbackMs: policy.quickFallbackMs,
    });
  }

  function handleMoveProvider(index: number, delta: -1 | 1) {
    if (!policy || saving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= policy.chain.length) return;
    const nextChain = [...policy.chain];
    const [moved] = nextChain.splice(index, 1);
    nextChain.splice(targetIndex, 0, moved);
    void commitPolicy({
      strategy: policy.strategy,
      chain: nextChain,
      quickFallbackMs: policy.quickFallbackMs,
    });
  }

  function handleApplyFallback(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!policy || !isFallbackEdited || saving) return;
    if (!isFallbackValid) {
      setShowRangeError(true);
      const field = event.currentTarget.elements.namedItem("quickFallbackMs");
      if (field instanceof HTMLInputElement) field.focus();
      return;
    }
    void commitPolicy({
      strategy: policy.strategy,
      chain: policy.chain,
      quickFallbackMs: parsedFallback,
    });
  }

  return (
    <section aria-label="Routing policy" className="core-panel">
      <div className="core-panel-head">
        <div className="flex items-center gap-2.5">
          <h2 className="core-panel-title">Routing policy</h2>
          <InlineRefreshingHint active={saving} label="Saving…" />
        </div>
        <p className="text-[13px] text-[var(--core-mute)]">
          {activeStrategy.description}
        </p>
      </div>

      <div className="flex flex-col gap-3.5 p-4">
        <div
          role="group"
          aria-label="Routing policy"
          className="flex flex-wrap items-center gap-2"
        >
          {STRATEGY_OPTIONS.map((option) => {
            const active = policy.strategy === option.value;
            return (
              <button
                key={option.value}
                type="button"
                className="core-chip-btn"
                aria-pressed={active}
                disabled={saving}
                onClick={() => {
                  handleSelectStrategy(option.value);
                }}
              >
                {renderStrategyIcon(option.value)}
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>

        {policy.strategy === "failover_chain" && (
          <div className="flex flex-col gap-3 border-t border-[var(--core-line)] pt-3.5 lg:flex-row lg:items-center lg:justify-between">
            <ol
              aria-label="Failover chain order"
              className="flex w-full flex-col gap-2 md:w-auto md:flex-row md:flex-wrap md:items-center"
            >
              {policy.chain.map((providerId, index) => {
                const providerName = formatProviderName(providerId);
                return (
                  <li
                    key={providerId}
                    className="flex w-full items-center justify-between rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] pl-3 pr-1 md:inline-flex md:w-auto md:justify-start"
                  >
                    <div className="flex items-center">
                      <span className="tabular-nums mr-2 font-mono text-[12px] font-semibold text-[var(--core-accent)]">
                        {index + 1}.
                      </span>
                      <span className="mr-1.5 text-[13px] font-medium text-[var(--core-fg)]">
                        {providerName}
                      </span>
                    </div>
                    <div className="flex items-center">
                      <button
                        type="button"
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[5px] text-[var(--core-mute)] transition-colors hover:text-[var(--core-fg)] disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-9 sm:min-w-9"
                        aria-label={`Move ${providerName} earlier`}
                        disabled={saving || index === 0}
                        onClick={() => {
                          handleMoveProvider(index, -1);
                        }}
                      >
                        <ChevronLeftIcon
                          className="h-4 w-4"
                          aria-hidden="true"
                        />
                      </button>
                      <button
                        type="button"
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[5px] text-[var(--core-mute)] transition-colors hover:text-[var(--core-fg)] disabled:cursor-not-allowed disabled:opacity-35 sm:min-h-9 sm:min-w-9"
                        aria-label={`Move ${providerName} later`}
                        disabled={saving || index === policy.chain.length - 1}
                        onClick={() => {
                          handleMoveProvider(index, 1);
                        }}
                      >
                        <ChevronRightIcon
                          className="h-4 w-4"
                          aria-hidden="true"
                        />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ol>

            <form
              noValidate
              onSubmit={handleApplyFallback}
              className="flex flex-col items-start gap-1 lg:shrink-0 lg:items-end"
            >
              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor={fallbackInputId}
                  className="text-[12px] font-medium whitespace-nowrap text-[var(--core-mute)]"
                >
                  Fail over after boot stall (ms)
                </label>
                <Input
                  id={fallbackInputId}
                  name="quickFallbackMs"
                  autoComplete="off"
                  type="number"
                  inputMode="numeric"
                  min={MIN_QUICK_FALLBACK_MS}
                  max={MAX_QUICK_FALLBACK_MS}
                  step={50}
                  value={fallbackText}
                  aria-invalid={isRangeErrorShown}
                  aria-describedby={fallbackHint ? applyHintId : undefined}
                  disabled={saving}
                  onChange={(event) => {
                    setFallbackDraft({
                      base: policy.quickFallbackMs,
                      value: event.target.value,
                    });
                    setShowRangeError(false);
                    if (errorMessage) setErrorMessage(null);
                  }}
                  className="tabular-nums min-h-11 w-28 bg-[var(--core-paper)] font-mono text-sm sm:min-h-9"
                />
                <button
                  type="submit"
                  className="core-chip-btn min-h-11 px-3.5 sm:min-h-9"
                  disabled={saving || !isFallbackEdited}
                  aria-describedby={fallbackHint ? applyHintId : undefined}
                >
                  Apply
                </button>
              </div>
              {/* Reserved line inside the form's own width, so the reason never widens the chain row or shifts it when it appears. */}
              <span
                id={applyHintId}
                aria-live="polite"
                className={`min-h-4 text-[11px] leading-4 ${
                  isRangeErrorShown
                    ? "text-[var(--status-err)]"
                    : "text-[var(--core-mute)]"
                }`}
              >
                {fallbackHint?.message ?? ""}
              </span>
            </form>
          </div>
        )}

        {errorMessage && (
          <p
            role="alert"
            className="text-xs"
            style={{ color: "var(--status-err)" }}
          >
            {errorMessage}
          </p>
        )}
      </div>
    </section>
  );
}
