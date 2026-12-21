import { useState } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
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
import { COMMAND_PRESETS, type PresetRuntime } from "@/lib/presets";
import {
  buildRunSizeItems,
  describePreviewSize,
  formatSubmitError,
  type SandboxSize,
  type SizeChoice,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];
export type ProviderSelection = "auto" | ProviderId;

export interface RoutePreviewView {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: "fastest" | "cheapest" | "failover_chain" | "pinned";
  size?: SandboxSize;
  resources: { vcpu: number; memoryGb: number } | null;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  quickFallbackMs: number | null;
  reason: string;
}

interface QuickRunBarProps {
  providers: Doc<"providers">[] | undefined;
  selectedTarget: ProviderSelection;
  onSelectTarget: (target: ProviderSelection) => void;
  selectedSize: SizeChoice;
  onSelectSize: (size: SizeChoice) => void;
  routePreview: RoutePreviewView | undefined;
  isPreviewRefreshing?: boolean;
  byokProviders?: ProviderId[];
  budgetTripped?: boolean;
  onSubmitRun: (args: {
    command: string;
    providerId?: ProviderId;
    runtime: PresetRuntime;
  }) => Promise<void>;
}

export function QuickRunBar({
  providers,
  selectedTarget,
  onSelectTarget,
  selectedSize,
  onSelectSize,
  routePreview,
  isPreviewRefreshing = false,
  byokProviders,
  budgetTripped,
  onSubmitRun,
}: QuickRunBarProps) {
  const sizeItems = buildRunSizeItems((byokProviders?.length ?? 0) > 0);
  const previewSize = routePreview ? describePreviewSize(routePreview) : null;
  const [command, setCommand] = useState(COMMAND_PRESETS[0].command);
  const [runtime, setRuntime] = useState<PresetRuntime>(
    COMMAND_PRESETS[0].runtime,
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const selectItems: Array<{
    label: string;
    value: ProviderSelection;
    disabled?: boolean;
  }> = [
    {
      label: "Auto (active policy)",
      value: "auto",
      disabled: false,
    },
    ...(providers ?? []).map((provider) => {
      const isByok = Boolean(byokProviders?.includes(provider.providerId));
      if (isByok) {
        return {
          label: `${provider.name} (BYOK)`,
          value: provider.providerId,
          disabled: false,
        };
      }
      if (budgetTripped) {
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

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = command.trim();
    if (!trimmed) {
      setErrorMessage("Enter a command before starting a run.");
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      await onSubmitRun({
        command: trimmed,
        providerId: selectedTarget === "auto" ? undefined : selectedTarget,
        runtime,
      });
    } catch (error) {
      setErrorMessage(formatSubmitError(error, "Failed to submit run."));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section aria-label="Quick run" className="core-panel">
      <div className="core-panel-head">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="core-panel-title">Quick run</h2>
          <span className="font-mono text-[12px] text-[var(--core-mute)]">
            Runtime: {runtime}
          </span>
        </div>

        <div
          role="status"
          aria-label="Live route preview"
          aria-live="polite"
          className="tabular-nums flex flex-wrap items-center gap-2 font-mono text-[12px] text-[var(--core-mute)]"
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
            className="shrink-0 text-[var(--core-accent)]"
          >
            <path d="M3 12h5c6 0 3-7 9-7h4m-4-3 4 3-4 3M9 12c5 0 2 7 8 7h4m-4-3 4 3-4 3" />
          </svg>
          {routePreview === undefined ? (
            <Skeleton className="h-4 w-56" />
          ) : routePreview.providerId ? (
            <span
              className={
                isPreviewRefreshing
                  ? "opacity-70 transition-opacity duration-150"
                  : "transition-opacity duration-150"
              }
            >
              <strong className="font-semibold text-[var(--core-fg)]">
                {routePreview.providerName}
                {byokProviders?.includes(routePreview.providerId)
                  ? " (BYOK)"
                  : ""}
              </strong>
              {previewSize ? ` · ${previewSize}` : ""}
              {" · "}~${routePreview.estimatedCostUsd.toFixed(6)}
              {" · "}~{routePreview.expectedBootMs}ms boot
              {routePreview.quickFallbackMs !== null
                ? ` · fallback ${routePreview.quickFallbackMs}ms`
                : ""}
            </span>
          ) : (
            <span style={{ color: "var(--status-err)" }}>
              No route: {routePreview.reason}
            </span>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-3 p-4">
        <div className="flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            {COMMAND_PRESETS.map((preset) => {
              const active = command === preset.command;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="core-chip-btn"
                  aria-pressed={active}
                  onClick={() => {
                    setCommand(preset.command);
                    setRuntime(preset.runtime);
                    setErrorMessage(null);
                  }}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="flex w-full flex-col gap-2 sm:flex-row md:w-auto md:shrink-0">
            <div className="w-full sm:w-56">
              <Select
                items={sizeItems}
                value={selectedSize}
                onValueChange={(value) => {
                  if (value) onSelectSize(value);
                }}
              >
                <SelectTrigger
                  aria-label="Select Sandbox Size"
                  className="min-h-11 w-full bg-[var(--core-paper)] text-[13px] sm:min-h-9"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent alignItemWithTrigger={false}>
                  <SelectGroup>
                    {sizeItems.map((item) => (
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

            <div className="w-full sm:w-64">
              <Select
                items={selectItems}
                value={selectedTarget}
                onValueChange={(value) => {
                  if (value) onSelectTarget(value);
                }}
                disabled={!providers || providers.length === 0}
              >
                <SelectTrigger
                  aria-label="Select sandbox routing target"
                  className="min-h-11 w-full bg-[var(--core-paper)] text-[13px] sm:min-h-9"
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
          </div>
        </div>

        <form
          onSubmit={(event) => {
            void handleSubmit(event);
          }}
          className="core-prompt"
        >
          <b className="core-prompt-dollar" aria-hidden="true">
            $
          </b>
          <input
            type="text"
            name="command"
            autoComplete="off"
            spellCheck={false}
            aria-label="Sandbox command"
            value={command}
            onChange={(event) => {
              setCommand(event.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
            placeholder="uname -a && python3 --version"
            className="core-prompt-input"
          />
          <button
            type="submit"
            aria-busy={submitting}
            disabled={
              submitting ||
              !providers ||
              providers.length === 0 ||
              (routePreview !== undefined && routePreview.providerId === null)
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
            <span>{submitting ? "Submitting…" : "Execute run"}</span>
          </button>
        </form>

        {errorMessage && (
          <Alert variant="destructive">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        )}
      </div>
    </section>
  );
}
