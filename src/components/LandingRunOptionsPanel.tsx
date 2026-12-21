import { KeyRoundIcon } from "lucide-react";
import type { Doc } from "../../convex/_generated/dataModel";
import type { ProviderSelection } from "@/components/QuickRunBar";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  COMMAND_PRESETS,
  type CommandPreset,
  type PresetRuntime,
} from "@/lib/presets";
import { formatUsd } from "@/lib/runDisplay";
import {
  buildRunSizeItems,
  describePreviewSize,
  type SandboxSize,
  type SizeChoice,
} from "@/lib/sandboxSizes";

type ProviderId = Doc<"providers">["providerId"];

const RUNTIMES: ReadonlyArray<PresetRuntime> = ["bash", "python", "node"];

export interface LandingRunOptionsSelectItem {
  label: string;
  value: ProviderSelection;
  disabled?: boolean;
}

export interface LandingRunOptionsPanelProps {
  command: string;
  runtime: PresetRuntime;
  selectedTarget: ProviderSelection;
  selectItems: Array<LandingRunOptionsSelectItem>;
  selectedSize: SizeChoice;
  hasByok: boolean;
  providersReady: boolean;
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
  onSelectTarget: (target: ProviderSelection) => void;
  onSelectSize: (size: SizeChoice) => void;
  onSelectRuntime: (runtime: PresetRuntime) => void;
  onOpenByok: () => void;
  onPrefetchByok?: () => void;
}

/** Lazy-loaded hero options drawer containing presets, provider pin selector, Sandbox Size, runtime, and BYOK trigger. */
export function LandingRunOptionsPanel({
  command,
  runtime,
  selectedTarget,
  selectItems,
  selectedSize,
  hasByok,
  providersReady,
  routePreview,
  byokProviders,
  onSelectPreset,
  onSelectTarget,
  onSelectSize,
  onSelectRuntime,
  onOpenByok,
  onPrefetchByok,
}: LandingRunOptionsPanelProps) {
  const sizeItems = buildRunSizeItems(hasByok);
  const previewSize = routePreview ? describePreviewSize(routePreview) : null;
  return (
    <div
      role="region"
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
                  onSelectPreset(preset);
                }}
                className={`min-h-11 rounded-[5px] border px-2.5 text-[13px] font-medium transition-colors sm:min-h-8 ${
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
            Sandbox Size
          </span>
          <Select
            items={sizeItems}
            value={selectedSize}
            onValueChange={(value) => {
              if (value) {
                onSelectSize(value);
              }
            }}
          >
            <SelectTrigger
              aria-label="Select Sandbox Size"
              className="min-h-11 w-full rounded-[6px] border-[var(--core-line)] bg-background text-[13px] sm:min-h-9"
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

        <div className="flex flex-col gap-1.5">
          <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
            Provider pin
          </span>
          <Select
            items={selectItems}
            value={selectedTarget}
            onValueChange={(value) => {
              if (value) {
                onSelectTarget(value);
              }
            }}
            disabled={!providersReady}
          >
            <SelectTrigger
              aria-label="Select sandbox routing target"
              className="min-h-11 w-full rounded-[6px] border-[var(--core-line)] bg-background text-[13px] sm:min-h-9"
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

        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
            Runtime
          </span>
          <div
            className="core-segment [&>button]:flex-1"
            role="group"
            aria-label="Command runtime"
          >
            {RUNTIMES.map((rt) => (
              <button
                key={rt}
                type="button"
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

      <div className="tabular-nums flex flex-wrap items-center justify-between gap-2 border-t border-[var(--core-line)] pt-2.5 text-[12px] text-[var(--core-mute)]">
        <div className="flex flex-wrap items-center gap-2">
          {routePreview?.providerId ? (
            <span>
              {routePreview.reason} · Boot ~{routePreview.expectedBootMs}ms ·{" "}
              {formatUsd(routePreview.estimatedCostUsd)}
              {previewSize ? ` · ${previewSize}` : ""}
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
          className="inline-flex min-h-11 items-center gap-1 text-[13px] font-medium text-[var(--core-accent)] underline underline-offset-4 hover:opacity-80 sm:min-h-8"
        >
          <KeyRoundIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>
            {byokProviders.length > 0
              ? `BYOK (${byokProviders.join(", ")})`
              : "Configure BYOK keys"}
          </span>
        </button>
      </div>
    </div>
  );
}
