import {
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ProviderId,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
} from "../../packages/sdk/src/providers/adapter";
import { PROVIDER_CATALOG } from "../../packages/sdk/src/providers/catalog";

export type { SandboxSize };

/** A Size select value: "default" sends no size, so each Provider uses its own default. */
export type SizeChoice = "default" | SandboxSize;

export interface SizeSelectItem {
  label: string;
  value: SizeChoice;
  disabled: boolean;
}

/** Largest Sandbox Size website visitors can request on shared keys. */
export const SHARED_KEY_MAX_SIZE: SandboxSize = "large";

const CATALOG_BY_ID = new Map(
  PROVIDER_CATALOG.map((descriptor) => [descriptor.id, descriptor]),
);

/** Turns a Size select value into the optional `size` argument (undefined for "default"). */
export function toSizeArg(choice: SizeChoice): SandboxSize | undefined {
  return choice === "default" ? undefined : choice;
}

/** Spreads `{ size }` into mutation or query args only when a size was chosen. */
export function sizeArgs(choice: SizeChoice): { size?: SandboxSize } {
  return choice === "default" ? {} : { size: choice };
}

export function formatResources(resources: SandboxResources): string {
  return `${resources.vcpu} vCPU / ${resources.memoryGb} GB`;
}

function sizeOptionLabel(size: SandboxSize): string {
  return `${size} (${formatResources(SANDBOX_SIZE_MINIMUMS[size])})`;
}

function sizesUpTo(max: SandboxSize): SandboxSize[] {
  return SANDBOX_SIZES.slice(0, SANDBOX_SIZES.indexOf(max) + 1);
}

/**
 * Size options for Runs (Mission Control and landing page). Shared keys reach
 * `large`; `xlarge` stays disabled with a "needs BYOK" hint until the visitor
 * has BYOK keys set.
 */
export function buildRunSizeItems(hasByok: boolean): SizeSelectItem[] {
  return [
    { label: "Default size", value: "default", disabled: false },
    ...SANDBOX_SIZES.map((size) => {
      const needsByok =
        SANDBOX_SIZES.indexOf(size) >
        SANDBOX_SIZES.indexOf(SHARED_KEY_MAX_SIZE);
      return {
        label:
          needsByok && !hasByok
            ? `${sizeOptionLabel(size)}, needs BYOK`
            : sizeOptionLabel(size),
        value: size,
        disabled: needsByok && !hasByok,
      };
    }),
  ];
}

/** Size options capped at `large`, for Races and demo Sessions (always shared keys). */
export function buildSharedSizeItems(): SizeSelectItem[] {
  return [
    { label: "Default size", value: "default", disabled: false },
    ...sizesUpTo(SHARED_KEY_MAX_SIZE).map((size) => ({
      label: sizeOptionLabel(size),
      value: size,
      disabled: false,
    })),
  ];
}

/** Falls back to "default" when a chosen size is no longer offered (for example BYOK keys were cleared). */
export function resolveSizeChoice(
  choice: SizeChoice,
  items: SizeSelectItem[],
): SizeChoice {
  const item = items.find((candidate) => candidate.value === choice);
  return item && !item.disabled ? choice : "default";
}

/** The catalog entry a Provider uses for a size, or its default entry when no size is given. */
export function getProviderSizeEntry(
  providerId: ProviderId,
  size?: SandboxSize,
): SizeTableEntry | undefined {
  const table = CATALOG_BY_ID.get(providerId)?.sizeTable;
  if (!table) return undefined;
  return size === undefined ? table.default : table.sizes[size];
}

export function providerSupportsSize(
  providerId: ProviderId,
  size?: SandboxSize,
): boolean {
  return getProviderSizeEntry(providerId, size) !== undefined;
}

export function getProviderSupportedSizes(
  providerId: ProviderId,
): SandboxSize[] {
  const sizes = CATALOG_BY_ID.get(providerId)?.sizeTable.sizes ?? {};
  return SANDBOX_SIZES.filter((size) => sizes[size] !== undefined);
}

/**
 * The vCPU/GB range a Provider's size table covers, smallest to largest entry
 * (for example "1/2 – 8/16"). A Provider without sized entries shows its default.
 */
export function formatProviderSizeRange(providerId: ProviderId): string | null {
  const descriptor = CATALOG_BY_ID.get(providerId);
  if (!descriptor) return null;
  const entries = getProviderSupportedSizes(providerId).flatMap((size) => {
    const entry = descriptor.sizeTable.sizes[size];
    return entry ? [entry] : [];
  });
  const first = entries[0] ?? descriptor.sizeTable.default;
  const last = entries[entries.length - 1] ?? descriptor.sizeTable.default;
  const low = `${first.vcpu}/${first.memoryGb}`;
  const high = `${last.vcpu}/${last.memoryGb}`;
  return low === high ? low : `${low} – ${high}`;
}

/**
 * The size a Route Preview would give and the hourly price at that size, for
 * example "medium · 2 vCPU / 4 GB · $0.1656/hr". Null when there is no route.
 */
export function describePreviewSize(preview: {
  providerId: ProviderId | null;
  size?: SandboxSize;
  resources: SandboxResources | null;
}): string | null {
  if (!preview.providerId || !preview.resources) return null;
  const entry = getProviderSizeEntry(preview.providerId, preview.size);
  const parts = [
    ...(preview.size ? [preview.size] : []),
    formatResources(preview.resources),
    ...(entry ? [`$${entry.hourlyUsd.toFixed(4)}/hr`] : []),
  ];
  return parts.join(" · ");
}

/** Why a Race lane can't run at a size, or null when the Provider has an entry for it. */
export function raceLaneSizeBlockReason(
  providerId: ProviderId,
  size?: SandboxSize,
): string | null {
  if (size === undefined || providerSupportsSize(providerId, size)) {
    return null;
  }
  return `no ${size} size`;
}

function providerName(providerId: string): string {
  return CATALOG_BY_ID.get(providerId as ProviderId)?.name ?? providerId;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

function readErrorData(error: unknown): Record<string, unknown> | null {
  if (typeof error !== "object" || error === null || !("data" in error)) {
    return null;
  }
  const data = (error as { data?: unknown }).data;
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : null;
}

function isSandboxSize(value: unknown): value is SandboxSize {
  return (
    typeof value === "string" && SANDBOX_SIZES.includes(value as SandboxSize)
  );
}

/**
 * Turns a Run, Race or Session submit error into a readable message. Handles
 * `size_unsupported` and `size_requires_byok`, then any other structured
 * ConvexError message, then the plain error message.
 */
export function formatSubmitError(error: unknown, fallback: string): string {
  const data = readErrorData(error);
  if (data?.code === "size_unsupported") {
    const details =
      typeof data.details === "object" && data.details !== null
        ? (data.details as { size?: unknown; providers?: unknown })
        : {};
    const size = isSandboxSize(details.size) ? details.size : "requested";
    const offered = Array.isArray(details.providers)
      ? details.providers.flatMap((item: unknown) => {
          if (typeof item !== "object" || item === null) return [];
          const { id, sizes } = item as { id?: unknown; sizes?: unknown };
          if (typeof id !== "string") return [];
          const list = Array.isArray(sizes) ? sizes.filter(isSandboxSize) : [];
          return [
            `${providerName(id)}: ${list.length > 0 ? list.join(", ") : "default only"}`,
          ];
        })
      : [];
    return offered.length > 0
      ? `The ${size} size isn't available here. Sizes by Provider: ${offered.join("; ")}. Pick another size or Provider.`
      : `No configured Provider offers the ${size} size. Pick another size.`;
  }
  if (data?.code === "size_requires_byok") {
    const byokSizes = SANDBOX_SIZES.slice(
      SANDBOX_SIZES.indexOf(SHARED_KEY_MAX_SIZE) + 1,
    );
    const size = byokSizes[0] ?? "xlarge";
    const names = PROVIDER_CATALOG.filter(
      (descriptor) => descriptor.sizeTable.sizes[size] !== undefined,
    ).map((descriptor) => descriptor.name);
    const keysFor = names.length > 0 ? ` for ${joinNames(names)}` : "";
    return `The ${size} size needs your own Provider keys on the website. Add BYOK keys${keysFor}, or pick ${SHARED_KEY_MAX_SIZE} or smaller.`;
  }
  if (typeof data?.message === "string" && data.message.trim().length > 0) {
    return data.message;
  }
  return error instanceof Error ? error.message : fallback;
}
