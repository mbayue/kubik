import { useId, useRef, useState } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
import { ProviderFlag } from "@/components/ProviderFlag";
import { SandboxSizeSelect } from "@/components/SandboxSizeSelect";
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
import { submitFormOnModEnter } from "@/lib/keyboard";
import { formatPolicyLabel, type RoutingStrategy } from "@/lib/routingLabels";
import { formatBootDurationSeconds, formatUsd } from "@/lib/runDisplay";
import {
  buildRunSizeItems,
  formatResources,
  formatSubmitError,
  type SandboxSize,
  type SizeChoice,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];
export type ProviderSelection = "auto" | ProviderId;

export interface RoutePreviewView {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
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
  activePolicyStrategy?: RoutingStrategy;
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
  activePolicyStrategy,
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
  const sizeItems = buildRunSizeItems(
    (byokProviders?.length ?? 0) > 0,
    providers?.some((provider) => provider.kind === "local"),
  );
  const [command, setCommand] = useState(COMMAND_PRESETS[0].command);
  const [runtime, setRuntime] = useState<PresetRuntime>(
    COMMAND_PRESETS[0].runtime,
  );
  const [submitting, setSubmitting] = useState(false);
  const commandInputRef = useRef<HTMLInputElement | null>(null);
  const errorId = useId();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const selectItems: Array<{
    label: string;
    value: ProviderSelection;
    disabled?: boolean;
  }> = [
    {
      label: activePolicyStrategy
        ? `Auto (${formatPolicyLabel(activePolicyStrategy)})`
        : "Auto (Routing Policy)",
      value: "auto",
      disabled: false,
    },
    ...(providers ?? []).map((provider) => {
      const isByok = Boolean(byokProviders?.includes(provider.providerId));
      if (provider.kind === "local") {
        return {
          label: `${provider.name} (Local container)`,
          value: provider.providerId,
          disabled: provider.status === "unconfigured",
        };
      }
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
            : `${provider.name} (shared keys)`,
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
      commandInputRef.current?.focus();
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
    <section aria-label="Quick run" className="core-panel p-4 sm:p-5">
      <h2 className="sr-only">Quick run</h2>
      <div className="flex flex-col gap-4">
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
            ref={commandInputRef}
            autoComplete="off"
            spellCheck={false}
            aria-label="Sandbox command"
            aria-invalid={Boolean(errorMessage)}
            aria-describedby={errorMessage ? errorId : undefined}
            value={command}
            onChange={(event) => {
              setCommand(event.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
            onKeyDown={submitFormOnModEnter}
            placeholder="uname -a && python3 --version…"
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
              width="16"
              height="16"
              fill="none"
            >
              <path d="M6 5v14l12-7Z" fill="currentColor" />
            </svg>
            <span>{submitting ? "Submitting…" : "Run"}</span>
          </button>
        </form>
        {errorMessage && (
          <Alert id={errorId} variant="destructive">
            <AlertDescription>{errorMessage}</AlertDescription>
          </Alert>
        )}
        <div
          role="status"
          aria-live="polite"
          aria-busy={routePreview === undefined}
          className="flex min-h-7 items-center gap-2.5 text-[15px] tabular-nums text-[var(--core-mute)]"
        >
          {routePreview?.providerId && (
            <ProviderFlag providerId={routePreview.providerId} size="sm" />
          )}
          {routePreview === undefined ? (
            <div className="min-w-0">
              <span className="sr-only">Resolving live route…</span>
              <Skeleton className="h-4 w-56 max-w-full" />
            </div>
          ) : routePreview.providerId ? (
            <span
              className={
                isPreviewRefreshing
                  ? "opacity-70 transition-opacity duration-150"
                  : "transition-opacity duration-150"
              }
            >
              Next Run goes to{" "}
              <strong className="font-semibold text-[var(--core-fg)]">
                {routePreview.providerName}
                {byokProviders?.includes(routePreview.providerId)
                  ? " (BYOK)"
                  : ""}
              </strong>
              {routePreview.resources
                ? `, ${routePreview.size ?? "default size"} ${formatResources(routePreview.resources)}`
                : ""}
              {", about "}
              {formatUsd(routePreview.estimatedCostUsd)}
              {", "}
              {formatBootDurationSeconds(routePreview.expectedBootMs)}
            </span>
          ) : (
            <span style={{ color: "var(--status-err)" }}>
              No route: {routePreview.reason}
            </span>
          )}
        </div>

        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div
            role="group"
            aria-label="Example commands"
            className="flex flex-wrap items-center gap-1.5"
          >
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

          <div className="flex w-full flex-col gap-2 sm:flex-row lg:w-auto lg:shrink-0">
            <div className="w-full sm:w-56">
              <SandboxSizeSelect
                items={sizeItems}
                value={selectedSize}
                onValueChange={onSelectSize}
                ariaLabel="Select Sandbox Size"
              />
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
                  className="min-h-11 w-full text-[14px] sm:min-h-9"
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
      </div>
    </section>
  );
}
