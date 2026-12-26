import {
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ProviderId,
  type SandboxResources,
  type SandboxSize,
} from "../../packages/sdk/src/providers/adapter";
import {
  PROVIDER_CATALOG,
  PROVIDER_CATALOG_BY_ID,
} from "../../packages/sdk/src/providers/catalog";
import {
  getSupportedSizes,
  isProviderSizeSupported,
  requiresByokOnWebsite,
  resolveProviderSizeEntry,
  SHARED_KEY_MAX_SIZE,
} from "../../packages/sdk/src/routing/engine";
import { formatHourlyUsd, NBSP } from "./numberFormat";

export type { SandboxSize };

/** A Size select value: "default" sends no size, so each Provider uses its own default. */
export type SizeChoice = "default" | SandboxSize;

export interface SizeSelectItem {
  label: string;
  value: SizeChoice;
  disabled: boolean;
}

/** Spreads `{ size }` into mutation or query args only when a size was chosen. */
export function sizeArgs(choice: SizeChoice): { size?: SandboxSize } {
  return choice === "default" ? {} : { size: choice };
}

export function formatResources(resources: SandboxResources): string {
  return `${resources.vcpu}${NBSP}vCPU / ${resources.memoryGb}${NBSP}GB`;
}

function sizeOptionLabel(size: SandboxSize): string {
  return `${size} (${formatResources(SANDBOX_SIZE_MINIMUMS[size])})`;
}

/**
 * Size options for Runs (Mission Control and landing page). Shared keys reach
 * `large`. Larger sizes require BYOK or a configured local Provider.
 */
export function buildRunSizeItems(
  hasByok: boolean,
  hasLocal = false,
): SizeSelectItem[] {
  return [
    { label: "Default size", value: "default", disabled: false },
    ...SANDBOX_SIZES.map((size) => {
      const needsByok = !hasLocal && requiresByokOnWebsite(size);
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
    ...SANDBOX_SIZES.filter((size) => !requiresByokOnWebsite(size)).map(
      (size) => ({
        label: sizeOptionLabel(size),
        value: size,
        disabled: false,
      }),
    ),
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
/**
 * The named Sandbox Size range a Provider supports (for example
 * "Sizes: small to medium"). A Provider without sized entries shows
 * "Default size only".
 */
export function formatProviderSizeRange(providerId: ProviderId): string | null {
  const descriptor = PROVIDER_CATALOG_BY_ID.get(providerId);
  if (!descriptor) return null;
  const supported = getSupportedSizes(descriptor.sizeTable);
  if (supported.length === 0) return "Default size only";
  if (supported.length === 1) return `Size: ${supported[0]}`;
  return `Sizes: ${supported[0]} to ${supported[supported.length - 1]}`;
}

/**
 * Exact vCPU/GB range and default size for a Provider tooltip.
 */
export function formatProviderSizeDetails(
  providerId: ProviderId,
): string | null {
  const descriptor = PROVIDER_CATALOG_BY_ID.get(providerId);
  if (!descriptor) return null;
  const entries = getSupportedSizes(descriptor.sizeTable).flatMap((size) => {
    const entry = resolveProviderSizeEntry({ providerId }, size);
    return entry ? [entry] : [];
  });
  const first = entries[0] ?? descriptor.sizeTable.default;
  const last = entries[entries.length - 1] ?? descriptor.sizeTable.default;
  const low = `${first.vcpu}/${first.memoryGb}`;
  const high = `${last.vcpu}/${last.memoryGb}`;
  const range = low === high ? low : `${low} to ${high}`;
  const def = descriptor.sizeTable.default;
  return `Sizes: ${range}${NBSP}vCPU/GB. Default: ${formatResources(def)}.`;
}

/**
 * The size a Route Preview would give and the hourly price at that size, for
 * example "medium · 2 vCPU / 4 GB · $0.1656/hr". Null when there is no route.
 */
export function describePreviewSize(
  preview: {
    providerId: ProviderId | null;
    size?: SandboxSize;
    resources: SandboxResources | null;
  },
  locale?: string,
): string | null {
  if (!preview.providerId || !preview.resources) return null;
  const entry = resolveProviderSizeEntry(
    { providerId: preview.providerId },
    preview.size,
  );
  const parts = [
    ...(preview.size ? [preview.size] : []),
    formatResources(preview.resources),
    ...(entry ? [formatHourlyUsd(entry.hourlyUsd, locale)] : []),
  ];
  return parts.join(" · ");
}

/** Why a Race lane can't run at a size, or null when the Provider has an entry for it. */
export function raceLaneSizeBlockReason(
  providerId: ProviderId,
  size?: SandboxSize,
): string | null {
  if (isProviderSizeSupported({ providerId }, size)) {
    return null;
  }
  return `no ${size} size`;
}

function providerName(providerId: string): string {
  return (
    PROVIDER_CATALOG_BY_ID.get(providerId as ProviderId)?.name ?? providerId
  );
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
    const size =
      SANDBOX_SIZES.find(requiresByokOnWebsite) ??
      SANDBOX_SIZES[SANDBOX_SIZES.length - 1];
    const names = PROVIDER_CATALOG.filter(
      (descriptor) =>
        descriptor.kind === "real" &&
        isProviderSizeSupported({ providerId: descriptor.id }, size),
    ).map((descriptor) => descriptor.name);
    const keysFor = names.length > 0 ? ` for ${joinNames(names)}` : "";
    return `The ${size} size needs your own Provider keys on the website. Add BYOK keys${keysFor}, or pick ${SHARED_KEY_MAX_SIZE} or smaller.`;
  }
  if (typeof data?.message === "string" && data.message.trim().length > 0) {
    return data.message;
  }
  return error instanceof Error ? error.message : fallback;
}
