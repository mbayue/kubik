import { ProviderFlag } from "@/components/ProviderFlag";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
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

  const moveFocusRef = useRef<{
    trigger: HTMLButtonElement;
    opposite: HTMLButtonElement;
    providerId: ProviderId;
    targetIndex: number;
  } | null>(null);
  const chain = policy?.chain;

  useLayoutEffect(() => {
    const move = moveFocusRef.current;
    if (!move) return;
    if (!move.opposite.isConnected) {
      // The buttons that asked for the focus shift are gone; drop the request.
      moveFocusRef.current = null;
      return;
    }
    if (chain?.[move.targetIndex] !== move.providerId) return;
    moveFocusRef.current = null;
    if (
      document.activeElement === move.trigger ||
      document.activeElement === document.body
    ) {
      move.opposite.focus();
    }
  }, [chain]);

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
      moveFocusRef.current = null;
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

  function handleMoveProvider(
    index: number,
    delta: -1 | 1,
    trigger: HTMLButtonElement,
  ) {
    if (!policy || saving) return;
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= policy.chain.length) return;
    const nextChain = [...policy.chain];
    const [moved] = nextChain.splice(index, 1);
    nextChain.splice(targetIndex, 0, moved);
    if (
      document.activeElement === trigger &&
      (targetIndex === 0 || targetIndex === nextChain.length - 1)
    ) {
      const opposite =
        delta === -1
          ? trigger.nextElementSibling
          : trigger.previousElementSibling;
      if (opposite instanceof HTMLButtonElement) {
        moveFocusRef.current = {
          trigger,
          opposite,
          providerId: moved,
          targetIndex,
        };
      }
    }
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
        <h2 className="core-panel-title">Routing policy</h2>
        <InlineRefreshingHint active={saving} label="Saving…" />
      </div>

      <div className="flex flex-col gap-4 px-5 pb-5">
        <div
          role="group"
          aria-label="Routing policy"
          className="core-segment"
          data-fill
        >
          {STRATEGY_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={policy.strategy === option.value}
              disabled={saving}
              onClick={() => {
                handleSelectStrategy(option.value);
              }}
            >
              {option.value === "failover_chain" ? "Failover" : option.label}
            </button>
          ))}
        </div>
        <p className="text-[14px] leading-snug text-[var(--core-mute)]">
          {activeStrategy.description}
        </p>

        {policy.strategy === "failover_chain" && (
          <>
            <ol aria-label="Failover chain order" className="flex flex-col">
              {policy.chain.map((providerId, index) => {
                const providerName = formatProviderName(providerId);
                return (
                  <li
                    key={providerId}
                    className="relative flex min-h-11 items-center gap-3 sm:min-h-10"
                  >
                    {index < policy.chain.length - 1 && (
                      <span
                        aria-hidden="true"
                        className="absolute top-1/2 left-[13px] h-full w-0.5 bg-[var(--core-line)]"
                      />
                    )}
                    <span className="relative inline-flex">
                      <ProviderFlag providerId={providerId} />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[15px] font-semibold">
                      {providerName}
                    </span>
                    <span className="flex">
                      <button
                        type="button"
                        className="core-icon-btn"
                        aria-label={`Move ${providerName} earlier`}
                        disabled={index === 0}
                        aria-disabled={saving || undefined}
                        onClick={(event) => {
                          handleMoveProvider(index, -1, event.currentTarget);
                        }}
                      >
                        <ArrowUpIcon className="h-4 w-4" aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="core-icon-btn"
                        aria-label={`Move ${providerName} later`}
                        disabled={index === policy.chain.length - 1}
                        aria-disabled={saving || undefined}
                        onClick={(event) => {
                          handleMoveProvider(index, 1, event.currentTarget);
                        }}
                      >
                        <ArrowDownIcon className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </span>
                  </li>
                );
              })}
            </ol>

            <form
              noValidate
              onSubmit={handleApplyFallback}
              className="flex flex-col items-start gap-1"
            >
              <div className="flex flex-wrap items-center gap-2">
                <label
                  htmlFor={fallbackInputId}
                  className="core-label basis-full"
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
                  className="tabular-nums min-h-11 w-28 font-mono text-sm sm:min-h-9"
                />
                <button
                  type="submit"
                  className="core-chip-btn"
                  disabled={saving || !isFallbackEdited}
                  aria-busy={saving}
                  aria-describedby={fallbackHint ? applyHintId : undefined}
                >
                  Save timeout
                </button>
              </div>
              {/* Reserved line inside the form's own width, so the reason never widens the chain row or shifts it when it appears. */}
              <span
                id={applyHintId}
                aria-live="polite"
                className={`min-h-4 text-[13px] leading-4 ${
                  isRangeErrorShown
                    ? "text-[var(--status-err)]"
                    : "text-[var(--core-mute)]"
                }`}
              >
                {fallbackHint?.message ?? ""}
              </span>
            </form>
          </>
        )}

        {errorMessage && (
          <p
            role="alert"
            className="text-[13px]"
            style={{ color: "var(--status-err)" }}
          >
            {errorMessage}
          </p>
        )}
      </div>
    </section>
  );
}
