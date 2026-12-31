import { useId } from "react";
import { KeyRoundIcon } from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import { SandboxSizeSelect } from "@/components/SandboxSizeSelect";
import {
  COMMAND_PRESETS,
  type CommandPreset,
  type PresetRuntime,
} from "@/lib/presets";
import { formatProviderName } from "@/lib/routingLabels";
import { formatMs } from "@/lib/numberFormat";
import { formatUsd } from "@/lib/runDisplay";
import {
  buildRunSizeItems,
  describePreviewSize,
  type SandboxSize,
  type SizeChoice,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];

const RUNTIMES: ReadonlyArray<PresetRuntime> = ["bash", "python", "node"];

export interface LandingRunOptionsPanelProps {
  /** Target of the disclosure button's `aria-controls`. */
  id?: string;
  command: string;
  runtime: PresetRuntime;
  selectedSize: SizeChoice;
  hasLocal?: boolean;
  routePreview:
    | {
        providerId: ProviderId | null;
        reason: string;
        size?: SandboxSize;
        resources: { vcpu: number; memoryGb: number } | null;
        expectedBootMs: number;
        estimatedCostUsd: number;
      }
    | undefined;
  byokProviders: ReadonlyArray<string>;
  onSelectPreset: (preset: CommandPreset) => void;
  onSelectSize: (size: SizeChoice) => void;
  onSelectRuntime: (runtime: PresetRuntime) => void;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

/** Lazy-loaded hero options: example commands, Sandbox Size, runtime, and BYOK trigger. Pinning happens on the route map. */
export function LandingRunOptionsPanel({
  id,
  command,
  runtime,
  selectedSize,
  hasLocal,
  routePreview,
  byokProviders,
  onSelectPreset,
  onSelectSize,
  onSelectRuntime,
  onOpenByok,
  onPrefetchByok,
}: LandingRunOptionsPanelProps) {
  const presetsLabelId = useId();
  const sizeId = useId();
  const sizeItems = buildRunSizeItems(byokProviders.length > 0, hasLocal);
  const previewSize = routePreview ? describePreviewSize(routePreview) : null;
  return (
    <div
      id={id}
      role="region"
      aria-label="Run options"
      className="mt-3 flex flex-col gap-3 rounded-[4px] bg-[var(--core-paper)] p-4 text-[14px]"
    >
      <div className="flex flex-col gap-1.5">
        <span id={presetsLabelId} className="core-label">
          Example commands
        </span>
        <div
          role="group"
          aria-labelledby={presetsLabelId}
          className="flex flex-wrap gap-1.5"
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
                  onSelectPreset(preset);
                }}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={sizeId} className="core-label">
            Sandbox Size
          </label>
          <SandboxSizeSelect
            id={sizeId}
            items={sizeItems}
            value={selectedSize}
            onValueChange={onSelectSize}
            ariaLabel="Sandbox Size"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="core-label">Runtime</span>
          <div
            className="core-segment [&>button]:flex-1"
            role="group"
            aria-label="Command runtime"
          >
            {RUNTIMES.map((rt) => (
              <button
                key={rt}
                type="button"
                translate="no"
                aria-pressed={runtime === rt}
                onClick={() => {
                  onSelectRuntime(rt);
                }}
              >
                {rt}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-t border-[var(--core-line)] pt-2.5 text-[13px] text-[var(--core-mute)]">
        <div className="flex flex-wrap items-center gap-2">
          {routePreview?.providerId ? (
            <span>
              {routePreview.reason}, Boot ~
              {formatMs(routePreview.expectedBootMs)},{" "}
              {formatUsd(routePreview.estimatedCostUsd)}
              {previewSize ? `, ${previewSize}` : ""}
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
          className="inline-flex min-h-11 items-center gap-1 text-[14px] font-semibold text-[var(--core-fg)] underline underline-offset-4 transition-colors hover:text-[var(--status-err)] sm:min-h-9"
        >
          <KeyRoundIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {byokProviders.length > 0
              ? `BYOK (${byokProviders.map(formatProviderName).join(", ")})`
              : "Provider keys (BYOK)"}
          </span>
        </button>
      </div>
    </div>
  );
}
