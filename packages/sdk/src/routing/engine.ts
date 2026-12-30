import {
  CAPABILITIES,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  ProviderAdapterError,
  SANDBOX_SIZES,
  type Capability,
  type ImageKind,
  type ProviderId,
  type ProviderKind,
  type ProviderSizeTable,
  type SandboxResources,
  type SandboxSize,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "../providers/adapter.js";
import { PROVIDER_CATALOG_BY_ID } from "../providers/catalog.js";

export const PRICE_TIE_RATIO = 0.1;
export const DEFAULT_ROUTING_CHAIN: ProviderId[] = [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
  "modal",
  "vercel",
  "sprites",
  "archil",
  "boat",
  "smolmachines",
  "docker",
];
export const DEFAULT_QUICK_FALLBACK_MS = 2000;

export type RoutingStrategy = "fastest" | "cheapest" | "failover_chain";

export interface RoutingProviderSnapshot {
  providerId: ProviderId;
  name: string;
  kind: ProviderKind;
  status: "healthy" | "degraded" | "cooldown" | "unconfigured";
  hourlyUsd: number;
  medianBootMs: number;
  medianExecMs: number;
  inCooldown: boolean;
  cooldownUntil: number | null;
  sizeTable?: ProviderSizeTable;
  imageKind?: ImageKind;
  capabilities?: readonly Capability[];
}

/** Every capability a request may require through `require`. */
export const VALID_CAPABILITIES: readonly Capability[] = CAPABILITIES;

export interface RoutingPolicyConfig {
  strategy: RoutingStrategy;
  chain: ProviderId[];
  quickFallbackMs: number;
}

export interface RoutingInput {
  providers: RoutingProviderSnapshot[];
  policy: RoutingPolicyConfig;
  pinnedProvider?: ProviderId | null;
  size?: SandboxSize;
  image?: string;
  /** Capabilities every routed Provider must offer. */
  require?: readonly Capability[];
  expectedSeconds?: number;
  byokProviders?: ProviderId[];
  budgetExhaustedForReal?: boolean;
}

export interface CandidateDecision {
  providerId: ProviderId;
  providerName: string;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  resources: SandboxResources;
}

export interface RoutePreviewResult {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
  size?: SandboxSize;
  resources: SandboxResources | null;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  quickFallbackMs: number | null;
  candidates: CandidateDecision[];
  reason: string;
}

export type ProviderSupportedSizes = {
  id: ProviderId;
  sizes: SandboxSize[];
};

export type SizeUnsupportedDetails = {
  size: SandboxSize;
  providers: ProviderSupportedSizes[];
};

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isProviderConfigured(
  provider: RoutingProviderSnapshot,
  byokSet: ReadonlySet<ProviderId>,
): boolean {
  return provider.status !== "unconfigured" || byokSet.has(provider.providerId);
}

function isProviderBudgetAllowed(
  provider: RoutingProviderSnapshot,
  byokSet: ReadonlySet<ProviderId>,
  budgetExhaustedForReal: boolean,
): boolean {
  return !(
    budgetExhaustedForReal &&
    provider.kind === "real" &&
    !byokSet.has(provider.providerId)
  );
}

function isProviderInCooldown(provider: RoutingProviderSnapshot): boolean {
  return provider.inCooldown || provider.status === "cooldown";
}

/** Largest Sandbox Size website visitors can request on shared keys. */
export const SHARED_KEY_MAX_SIZE: SandboxSize = "large";

/** Whether a website request at this size may route only to the visitor's BYOK Providers. */
export function requiresByokOnWebsite(size?: SandboxSize): boolean {
  return (
    size !== undefined &&
    SANDBOX_SIZES.indexOf(size) > SANDBOX_SIZES.indexOf(SHARED_KEY_MAX_SIZE)
  );
}

/** Whether two requests ask for the same size; a missing size equals no size. */
export function sameSize(
  a?: SandboxSize | null,
  b?: SandboxSize | null,
): boolean {
  return (a ?? undefined) === (b ?? undefined);
}

/** The de-duplicated `require` of a request, or undefined when it asks for nothing. */
export function normalizeRequire(
  require?: readonly Capability[] | null,
): Capability[] | undefined {
  if (!require || require.length === 0) {
    return undefined;
  }
  return [...new Set(require)];
}

/** Whether two requests require the same capability set; a missing `require` equals an empty one. */
export function sameRequire(
  a?: readonly Capability[] | null,
  b?: readonly Capability[] | null,
): boolean {
  const left = new Set(a ?? []);
  const right = new Set(b ?? []);
  if (left.size !== right.size) {
    return false;
  }
  for (const capability of left) {
    if (!right.has(capability)) {
      return false;
    }
  }
  return true;
}

export function toResources(
  entry: Pick<SizeTableEntry, "vcpu" | "memoryGb">,
): SandboxResources {
  return { vcpu: entry.vcpu, memoryGb: entry.memoryGb };
}

export function getSupportedSizes(table: ProviderSizeTable): SandboxSize[] {
  return SANDBOX_SIZES.filter((size) => Boolean(table.sizes[size]));
}

function providerSizeTable(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
): ProviderSizeTable | undefined {
  return (
    provider.sizeTable ??
    PROVIDER_CATALOG_BY_ID.get(provider.providerId)?.sizeTable
  );
}

export function resolveProviderSizeEntry(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
  size?: SandboxSize,
): SizeTableEntry | null {
  const table = providerSizeTable(provider);
  if (!table) {
    return null;
  }
  return size !== undefined ? (table.sizes[size] ?? null) : table.default;
}

export function isProviderSizeSupported(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
  size?: SandboxSize,
): boolean {
  if (size === undefined) {
    return true;
  }
  return resolveProviderSizeEntry(provider, size) !== null;
}

export function buildSizeUnsupportedDetails(
  providers: RoutingProviderSnapshot[],
  size: SandboxSize,
  byokProviders?: ProviderId[],
): SizeUnsupportedDetails {
  const byokSet = new Set<ProviderId>(byokProviders ?? []);
  const configured = providers.filter((provider) =>
    isProviderConfigured(provider, byokSet),
  );
  return {
    size,
    providers: configured.map((provider) => {
      const table = providerSizeTable(provider);
      return {
        id: provider.providerId,
        sizes: table ? getSupportedSizes(table) : [],
      };
    }),
  };
}

export interface SizeUnsupportedCheck {
  /** Providers the request may route to. */
  pool: RoutingProviderSnapshot[];
  size?: SandboxSize;
  byokProviders?: ProviderId[];
  /** The pinned Provider, or every lane of a Race. */
  pinned?: ProviderId | readonly ProviderId[] | null;
  budgetExhaustedForReal?: boolean;
  /** Providers listed in the details; defaults to `pool`. */
  detailsPool?: RoutingProviderSnapshot[];
}

export interface SizeUnsupported {
  message: string;
  details: SizeUnsupportedDetails;
}

/**
 * Finds why a sized request can't be served: a pinned Provider or Race lane
 * without an entry for the size, or no configured Provider in the pool with
 * one. Returns null when the size isn't the problem. Callers wrap the result
 * in their own `size_unsupported` error.
 */
export function findSizeUnsupported(
  check: SizeUnsupportedCheck,
): SizeUnsupported | null {
  const { pool, size } = check;
  if (size === undefined) {
    return null;
  }
  const byokSet = new Set<ProviderId>(check.byokProviders ?? []);
  const withDetails = (message: string): SizeUnsupported => ({
    message,
    details: buildSizeUnsupportedDetails(
      check.detailsPool ?? pool,
      size,
      check.byokProviders,
    ),
  });

  const pinnedIds =
    typeof check.pinned === "string" ? [check.pinned] : (check.pinned ?? []);
  const subject =
    typeof check.pinned === "string" ? "Pinned provider" : "Provider";
  for (const providerId of pinnedIds) {
    const target = pool.find((provider) => provider.providerId === providerId);
    if (
      target &&
      isProviderConfigured(target, byokSet) &&
      !isProviderSizeSupported(target, size)
    ) {
      return withDetails(
        `${subject} "${target.name}" does not support size "${size}"`,
      );
    }
  }

  const budgetExhaustedForReal = Boolean(check.budgetExhaustedForReal);
  const usable = pool.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (
    usable.length > 0 &&
    !usable.some((provider) => isProviderSizeSupported(provider, size))
  ) {
    return withDetails(`No configured providers support size "${size}"`);
  }
  return null;
}

/**
 * The Providers that take every size and image filter of a request together.
 * Later checks (image, capabilities) run over this pool so a combined filter
 * that matches no Provider reports the filter that empties the pool.
 */
export function narrowPoolBySizeAndImage<
  T extends Pick<
    RoutingProviderSnapshot,
    "providerId" | "sizeTable" | "imageKind"
  >,
>(pool: T[], filters: { size?: SandboxSize; image?: string }): T[] {
  return pool.filter(
    (provider) =>
      isProviderSizeSupported(provider, filters.size) &&
      isProviderImageSupported(provider, filters.image),
  );
}

/** Tools a Session needs from its sandbox image. */
export const REQUIRED_SESSION_TOOLS = [
  "bash",
  "setsid",
  "tar",
  "base64",
  "stat",
  "dd",
] as const;

export { IMAGE_SESSION_CREATE_DEADLINE_MS };

/** Prints the name of each required tool the sandbox image lacks, one per line. */
export const REQUIRED_SESSION_TOOLS_CHECK_COMMAND = `for t in ${REQUIRED_SESSION_TOOLS.join(" ")}; do command -v "$t" >/dev/null 2>&1 || printf '%s\n' "$t"; done`;

/** Returns the required Session tools a tool-check run reported as missing. */
export function parseMissingSessionTools(stdout: string): string[] {
  const reported = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return REQUIRED_SESSION_TOOLS.filter((tool) => reported.includes(tool));
}

/**
 * Checks a freshly booted Custom Image sandbox for the tools Session features
 * need. A missing tool, a non-zero exit or a `setup` error from the check tears
 * the sandbox down and throws a `setup` error (no failover). Any other error
 * from the check (timeout, transport, 5xx) tears the sandbox down and throws an
 * `infra` error so the next `oci` Provider is tried.
 */
export async function verifyImageSessionTools(options: {
  handle: SessionSandboxHandle;
  providerId: ProviderId;
  onKillFallback?: () => Promise<void>;
}): Promise<void> {
  const { handle, providerId, onKillFallback } = options;
  let missing: string[] = [];
  let failure: string | null = null;
  let failureClass: "setup" | "infra" = "setup";
  try {
    const result = await handle.exec(REQUIRED_SESSION_TOOLS_CHECK_COMMAND, {
      timeoutSeconds: 30,
    });
    missing = parseMissingSessionTools(result.stdout);
    if (result.exitCode !== 0 && missing.length === 0) {
      failure = `the tool check exited with code ${result.exitCode}`;
    }
  } catch (error) {
    failure =
      error instanceof Error
        ? `the tool check failed (${error.message})`
        : "the tool check failed";
    failureClass =
      error instanceof ProviderAdapterError && error.failureClass === "setup"
        ? "setup"
        : "infra";
  }
  if (missing.length === 0 && failure === null) {
    return;
  }

  try {
    await handle.kill();
  } catch {
    await onKillFallback?.().catch(() => {});
  }
  await handle.dispose?.().catch(() => {});
  throw new ProviderAdapterError(
    providerId,
    failureClass,
    missing.length > 0
      ? `Custom image is missing required tools: ${missing.join(", ")}. Add them to the image or use another image.`
      : `Custom image could not be verified: ${failure}`,
    failureClass === "setup" ? 422 : undefined,
  );
}
const MAX_IMAGE_REF_LENGTH = 512;
const IMAGE_DIGEST_PATTERN = /^(.+)@sha256:[0-9a-f]{64}$/;
const IMAGE_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const IMAGE_HOST_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?::\d{1,5})?$/;

export type CustomImageParseResult =
  { ok: true; image: string } | { ok: false; message: string };

function invalidImage(message: string): CustomImageParseResult {
  return { ok: false, message };
}

/**
 * Validates a Custom Image reference: a public OCI reference with a digest or
 * an explicit tag other than `latest`, so the same image boots every time.
 */
export function parseCustomImageRef(raw: unknown): CustomImageParseResult {
  if (typeof raw !== "string" || raw.length === 0) {
    return invalidImage("image must be a non-empty string");
  }
  if (raw.length > MAX_IMAGE_REF_LENGTH) {
    return invalidImage(
      `image must be at most ${MAX_IMAGE_REF_LENGTH} characters`,
    );
  }
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) {
    return invalidImage(
      "image must not contain whitespace or control characters",
    );
  }
  if (raw.includes("://")) {
    return invalidImage("image must not include a URL scheme");
  }

  let name = raw;
  const atIndex = raw.indexOf("@");
  let hasDigest = false;
  if (atIndex !== -1) {
    const digestMatch = IMAGE_DIGEST_PATTERN.exec(raw);
    if (!digestMatch || digestMatch[1].includes("@")) {
      return invalidImage(
        "image must not include credentials; a digest must look like @sha256:<64 hex>",
      );
    }
    name = digestMatch[1];
    hasDigest = true;
  }

  const segments = name.split("/");
  const last = segments[segments.length - 1];
  const colonIndex = last.indexOf(":");
  let repoLast = last;
  if (colonIndex !== -1) {
    repoLast = last.slice(0, colonIndex);
    const tag = last.slice(colonIndex + 1);
    if (!IMAGE_TAG_PATTERN.test(tag)) {
      return invalidImage("image tag is not valid");
    }
    if (!hasDigest && tag.toLowerCase() === "latest") {
      return invalidImage(
        'image must not use the "latest" tag; pin a version tag or a digest',
      );
    }
  } else if (!hasDigest) {
    return invalidImage(
      "image needs an explicit tag (not latest) or a @sha256 digest",
    );
  }

  const repoSegments = [...segments.slice(0, -1), repoLast];
  const valid = repoSegments.every((segment, index) =>
    index === 0 && repoSegments.length > 1
      ? IMAGE_HOST_SEGMENT_PATTERN.test(segment)
      : IMAGE_PATH_SEGMENT_PATTERN.test(segment),
  );
  if (!valid) {
    return invalidImage("image is not a valid OCI reference");
  }
  return { ok: true, image: raw };
}

export function isValidCustomImageRef(raw: string): boolean {
  return parseCustomImageRef(raw).ok;
}

/** Whether two requests ask for the same image; a missing image equals no image. */
export function sameImage(a?: string | null, b?: string | null): boolean {
  return (a ?? undefined) === (b ?? undefined);
}

export type ImageUnsupportedDetails = {
  image: string;
  providers: ProviderId[];
};

export function resolveProviderImageKind(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "imageKind">,
): ImageKind | undefined {
  return (
    provider.imageKind ??
    PROVIDER_CATALOG_BY_ID.get(provider.providerId)?.imageKind
  );
}

export function providerSupportsSessions({
  providerId,
}: {
  providerId: ProviderId;
}): boolean {
  return PROVIDER_CATALOG_BY_ID.get(providerId)?.supportsSessions !== false;
}

export function isProviderImageSupported(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "imageKind">,
  image?: string,
): boolean {
  if (!image) {
    return true;
  }
  return (
    providerSupportsSessions(provider) &&
    resolveProviderImageKind(provider) === "oci"
  );
}

export interface ImageUnsupportedCheck {
  /** Providers the request may route to. */
  pool: RoutingProviderSnapshot[];
  image?: string;
  byokProviders?: ProviderId[];
  pinned?: ProviderId | null;
  budgetExhaustedForReal?: boolean;
  /** Providers listed in the details; defaults to `pool`. */
  detailsPool?: RoutingProviderSnapshot[];
}

export interface ImageUnsupported {
  message: string;
  details: ImageUnsupportedDetails;
}

/**
 * Finds why an image request can't be served: a pinned Provider without
 * `oci` image support, or no configured Provider in the pool with it. Returns
 * null when the image isn't the problem.
 */
export function findImageUnsupported(
  check: ImageUnsupportedCheck,
): ImageUnsupported | null {
  const { pool, image } = check;
  if (!image) {
    return null;
  }
  const byokSet = new Set<ProviderId>(check.byokProviders ?? []);
  const ociProviders = (check.detailsPool ?? pool)
    .filter((provider) => resolveProviderImageKind(provider) === "oci")
    .map((provider) => provider.providerId);
  const withDetails = (message: string): ImageUnsupported => ({
    message,
    details: { image, providers: ociProviders },
  });

  if (check.pinned) {
    const target = pool.find(
      (provider) => provider.providerId === check.pinned,
    );
    if (
      target &&
      isProviderConfigured(target, byokSet) &&
      !isProviderImageSupported(target, image)
    ) {
      return withDetails(
        `Pinned provider "${target.name}" does not support custom images`,
      );
    }
  }

  const budgetExhaustedForReal = Boolean(check.budgetExhaustedForReal);
  const usable = pool.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (
    usable.length > 0 &&
    !usable.some((provider) => isProviderImageSupported(provider, image))
  ) {
    return withDetails("No configured providers support custom images");
  }
  return null;
}

export type CapabilitiesParseResult =
  { ok: true; value: Capability[] } | { ok: false; message: string };

/**
 * Validates the `require` input: an array of known capability names. Returns
 * the de-duplicated list in request order; a missing value is an empty list.
 */
export function parseRequiredCapabilities(
  raw: unknown,
): CapabilitiesParseResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "require must be an array of capabilities" };
  }
  const value: Capability[] = [];
  for (const item of raw) {
    if (
      typeof item !== "string" ||
      !VALID_CAPABILITIES.includes(item as Capability)
    ) {
      const shown = typeof item === "string" ? item.slice(0, 40) : typeof item;
      return {
        ok: false,
        message: `Invalid capability "${shown}". Expected one of: ${VALID_CAPABILITIES.join(", ")}`,
      };
    }
    if (!value.includes(item as Capability)) {
      value.push(item as Capability);
    }
  }
  return { ok: true, value };
}

/** Capabilities a Provider offers, with `custom-image` derived from its image kind. */
export function resolveProviderCapabilities(
  provider: Pick<
    RoutingProviderSnapshot,
    "providerId" | "imageKind" | "capabilities"
  >,
): Capability[] {
  const base =
    provider.capabilities ??
    PROVIDER_CATALOG_BY_ID.get(provider.providerId)?.capabilities ??
    [];
  const resolved = [...base];
  if (
    providerSupportsSessions(provider) &&
    resolveProviderImageKind(provider) === "oci" &&
    !resolved.includes("custom-image")
  ) {
    resolved.push("custom-image");
  }
  return resolved;
}

/** The required capabilities a Provider does not offer. */
export function providerMissingCapabilities(
  provider: Pick<
    RoutingProviderSnapshot,
    "providerId" | "imageKind" | "capabilities"
  >,
  require?: readonly Capability[],
): Capability[] {
  if (!require || require.length === 0) {
    return [];
  }
  const offered = resolveProviderCapabilities(provider);
  return require.filter((capability) => !offered.includes(capability));
}

export function isProviderCapabilitiesSupported(
  provider: Pick<
    RoutingProviderSnapshot,
    "providerId" | "imageKind" | "capabilities"
  >,
  require?: readonly Capability[],
): boolean {
  return providerMissingCapabilities(provider, require).length === 0;
}

export type ProviderCapabilities = {
  id: ProviderId;
  capabilities: Capability[];
};

export type CapabilitiesUnsupportedDetails = {
  require: Capability[];
  providers: ProviderCapabilities[];
};

export interface CapabilitiesUnsupported {
  message: string;
  details: CapabilitiesUnsupportedDetails;
}

export interface CapabilitiesUnsupportedCheck {
  /** Providers the request may route to. */
  pool: RoutingProviderSnapshot[];
  require?: readonly Capability[];
  byokProviders?: ProviderId[];
  /** The pinned Provider, or every lane of a Race. */
  pinned?: ProviderId | readonly ProviderId[] | null;
  budgetExhaustedForReal?: boolean;
  /** Providers listed in the details; defaults to `pool`. */
  detailsPool?: RoutingProviderSnapshot[];
}

export function buildCapabilitiesUnsupportedDetails(
  providers: RoutingProviderSnapshot[],
  require: readonly Capability[],
  byokProviders?: ProviderId[],
): CapabilitiesUnsupportedDetails {
  const byokSet = new Set<ProviderId>(byokProviders ?? []);
  return {
    require: [...require],
    providers: providers
      .filter((provider) => isProviderConfigured(provider, byokSet))
      .map((provider) => ({
        id: provider.providerId,
        capabilities: resolveProviderCapabilities(provider),
      })),
  };
}

/**
 * Finds why a request with `require` can't be served: a pinned Provider or
 * Race lane that lacks a required capability, or no configured Provider in
 * the pool that offers all of them. Returns null when capabilities aren't the
 * problem.
 */
export function findCapabilitiesUnsupported(
  check: CapabilitiesUnsupportedCheck,
): CapabilitiesUnsupported | null {
  const { pool, require } = check;
  if (!require || require.length === 0) {
    return null;
  }
  const byokSet = new Set<ProviderId>(check.byokProviders ?? []);
  const withDetails = (message: string): CapabilitiesUnsupported => ({
    message,
    details: buildCapabilitiesUnsupportedDetails(
      check.detailsPool ?? pool,
      require,
      check.byokProviders,
    ),
  });
  const list = require.join(", ");

  const pinnedIds =
    typeof check.pinned === "string" ? [check.pinned] : (check.pinned ?? []);
  const subject =
    typeof check.pinned === "string" ? "Pinned provider" : "Provider";
  for (const providerId of pinnedIds) {
    const target = pool.find((provider) => provider.providerId === providerId);
    if (
      target &&
      isProviderConfigured(target, byokSet) &&
      !isProviderCapabilitiesSupported(target, require)
    ) {
      const missing = providerMissingCapabilities(target, require).join(", ");
      return withDetails(
        `${subject} "${target.name}" does not support required capabilities: ${missing}`,
      );
    }
  }

  const budgetExhaustedForReal = Boolean(check.budgetExhaustedForReal);
  const usable = pool.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (
    usable.length > 0 &&
    !usable.some((provider) =>
      isProviderCapabilitiesSupported(provider, require),
    )
  ) {
    return withDetails(
      `No configured providers support required capabilities: ${list}`,
    );
  }
  return null;
}

function toCandidateDecision(
  provider: RoutingProviderSnapshot,
  expectedSeconds: number,
  size?: SandboxSize,
): CandidateDecision {
  const entry = resolveProviderSizeEntry(provider, size);
  const hourlyUsd =
    size !== undefined && entry ? entry.hourlyUsd : provider.hourlyUsd;
  const resources: SandboxResources = entry
    ? toResources(entry)
    : { vcpu: 1, memoryGb: 1 };
  return {
    providerId: provider.providerId,
    providerName: provider.name,
    estimatedCostUsd: estimateCostForSeconds(hourlyUsd, expectedSeconds),
    expectedBootMs: provider.medianBootMs,
    expectedTotalMs: provider.medianBootMs + provider.medianExecMs,
    resources,
  };
}
export function estimateCostForSeconds(
  hourlyUsd: number,
  expectedSeconds: number,
): number {
  const seconds = Math.max(1, expectedSeconds);
  return Number(((hourlyUsd / 3600) * seconds).toFixed(6));
}

export function selectCandidates(input: RoutingInput): CandidateDecision[] {
  const byokSet = new Set<ProviderId>(input.byokProviders ?? []);
  const budgetExhaustedForReal = Boolean(input.budgetExhaustedForReal);
  const expectedSeconds = Math.max(1, input.expectedSeconds ?? 5);

  if (input.pinnedProvider) {
    const pinned = input.providers.find(
      (provider) => provider.providerId === input.pinnedProvider,
    );
    if (
      !pinned ||
      !isProviderConfigured(pinned, byokSet) ||
      !isProviderBudgetAllowed(pinned, byokSet, budgetExhaustedForReal) ||
      !isProviderSizeSupported(pinned, input.size) ||
      !isProviderImageSupported(pinned, input.image) ||
      !isProviderCapabilitiesSupported(pinned, input.require)
    ) {
      return [];
    }
    return [toCandidateDecision(pinned, expectedSeconds, input.size)];
  }

  const eligibleProviders = input.providers.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal) &&
      isProviderSizeSupported(provider, input.size) &&
      isProviderImageSupported(provider, input.image) &&
      isProviderCapabilitiesSupported(provider, input.require) &&
      !isProviderInCooldown(provider),
  );

  if (eligibleProviders.length === 0) {
    return [];
  }

  const candidates = eligibleProviders.map((provider) =>
    toCandidateDecision(provider, expectedSeconds, input.size),
  );

  switch (input.policy.strategy) {
    case "fastest":
      return [...candidates].sort(
        (a, b) =>
          a.expectedTotalMs - b.expectedTotalMs ||
          a.estimatedCostUsd - b.estimatedCostUsd ||
          compareLex(a.providerId, b.providerId),
      );

    case "cheapest": {
      const minCost = Math.min(
        ...candidates.map((candidate) => candidate.estimatedCostUsd),
      );
      const tieCeiling =
        minCost === 0 ? 0 : minCost * (1 + PRICE_TIE_RATIO) + 1e-9;

      return [...candidates].sort((a, b) => {
        const aInBand = a.estimatedCostUsd <= tieCeiling;
        const bInBand = b.estimatedCostUsd <= tieCeiling;
        if (aInBand !== bInBand) {
          return aInBand ? -1 : 1;
        }
        if (aInBand) {
          return (
            a.expectedTotalMs - b.expectedTotalMs ||
            a.estimatedCostUsd - b.estimatedCostUsd ||
            compareLex(a.providerId, b.providerId)
          );
        }
        return (
          a.estimatedCostUsd - b.estimatedCostUsd ||
          a.expectedTotalMs - b.expectedTotalMs ||
          compareLex(a.providerId, b.providerId)
        );
      });
    }

    case "failover_chain": {
      const byId = new Map<ProviderId, CandidateDecision>();
      for (const candidate of candidates) {
        byId.set(candidate.providerId, candidate);
      }

      const ordered: CandidateDecision[] = [];
      const seen = new Set<ProviderId>();
      for (const providerId of input.policy.chain) {
        if (seen.has(providerId)) continue;
        seen.add(providerId);
        const match = byId.get(providerId);
        if (match) {
          ordered.push(match);
        }
      }
      return ordered;
    }
  }
}

function buildEmptyReason(input: RoutingInput): string {
  const byokSet = new Set<ProviderId>(input.byokProviders ?? []);
  const budgetExhaustedForReal = Boolean(input.budgetExhaustedForReal);

  if (input.pinnedProvider) {
    const pinned = input.providers.find(
      (provider) => provider.providerId === input.pinnedProvider,
    );
    if (!pinned) {
      return `Pinned provider "${input.pinnedProvider}" is unavailable`;
    }
    if (!isProviderConfigured(pinned, byokSet)) {
      return `Pinned provider "${pinned.name}" is unconfigured`;
    }
    if (!isProviderBudgetAllowed(pinned, byokSet, budgetExhaustedForReal)) {
      return `Pinned provider "${pinned.name}" blocked by daily budget cap`;
    }
    if (input.size && !isProviderSizeSupported(pinned, input.size)) {
      return `Pinned provider "${pinned.name}" does not support size "${input.size}"`;
    }
    if (input.image && !isProviderImageSupported(pinned, input.image)) {
      return `Pinned provider "${pinned.name}" does not support custom images`;
    }
    if (!isProviderCapabilitiesSupported(pinned, input.require)) {
      return `Pinned provider "${pinned.name}" does not support required capabilities: ${providerMissingCapabilities(pinned, input.require).join(", ")}`;
    }
    return `Pinned provider "${pinned.name}" is unavailable`;
  }

  if (input.providers.length === 0) {
    return "No providers available";
  }

  const configured = input.providers.filter((provider) =>
    isProviderConfigured(provider, byokSet),
  );
  if (configured.length === 0) {
    return "No configured providers available";
  }

  const budgetAllowed = configured.filter((provider) =>
    isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (budgetAllowed.length === 0) {
    return "Daily real-provider budget reached; provide BYOK keys to continue.";
  }

  const sizeMatched = input.size
    ? budgetAllowed.filter((provider) =>
        isProviderSizeSupported(provider, input.size),
      )
    : budgetAllowed;
  if (input.size && sizeMatched.length === 0) {
    return `No configured providers support size "${input.size}"`;
  }

  const imageMatched = input.image
    ? sizeMatched.filter((provider) =>
        isProviderImageSupported(provider, input.image),
      )
    : sizeMatched;
  if (input.image && imageMatched.length === 0) {
    return input.size
      ? `No configured providers support both size "${input.size}" and custom images`
      : "No configured providers support custom images";
  }

  const capabilityMatched = input.require?.length
    ? imageMatched.filter((provider) =>
        isProviderCapabilitiesSupported(provider, input.require),
      )
    : imageMatched;
  if (input.require?.length && capabilityMatched.length === 0) {
    return `No configured providers support required capabilities: ${input.require.join(", ")}`;
  }

  const active = capabilityMatched.filter(
    (provider) => !isProviderInCooldown(provider),
  );
  if (active.length === 0) {
    if (input.require?.length) {
      return "All configured providers that fit the request are currently in cooldown";
    }
    if (input.image) {
      return "All configured providers that fit the request are currently in cooldown";
    }
    if (input.size) {
      return `All configured providers supporting size "${input.size}" are currently in cooldown`;
    }
    return "All configured providers are currently in cooldown";
  }

  return "No eligible providers match the active failover chain";
}

function buildSelectionReason(strategy: RoutingStrategy | "pinned"): string {
  switch (strategy) {
    case "pinned":
      return "Pinned by operator";
    case "fastest":
      return "Lowest rolling latency";
    case "cheapest":
      return "Lowest cost (within 10% tie band broken by speed)";
    case "failover_chain":
      return "Failover chain primary";
  }
}

export function computeRoutePreview(input: RoutingInput): RoutePreviewResult {
  const strategy: RoutingStrategy | "pinned" = input.pinnedProvider
    ? "pinned"
    : input.policy.strategy;
  const candidates = selectCandidates(input);
  const sizeField = input.size ? { size: input.size } : {};

  if (candidates.length === 0) {
    return {
      providerId: null,
      providerName: null,
      strategy,
      ...sizeField,
      resources: null,
      estimatedCostUsd: 0,
      expectedBootMs: 0,
      expectedTotalMs: 0,
      quickFallbackMs: null,
      candidates: [],
      reason: buildEmptyReason(input),
    };
  }

  const primary = candidates[0];
  const quickFallbackMs =
    !input.pinnedProvider && input.policy.strategy === "failover_chain"
      ? input.policy.quickFallbackMs
      : null;

  return {
    providerId: primary.providerId,
    providerName: primary.providerName,
    strategy,
    ...sizeField,
    resources: primary.resources,
    estimatedCostUsd: primary.estimatedCostUsd,
    expectedBootMs: primary.expectedBootMs,
    expectedTotalMs: primary.expectedTotalMs,
    quickFallbackMs,
    candidates,
    reason: buildSelectionReason(strategy),
  };
}

export type PlanKind = "run" | "race" | "session";

export type PlanReason =
  | "ok"
  | "no_provider"
  | "budget_exceeded"
  | "size_unsupported"
  | "image_unsupported"
  | "capabilities_unsupported"
  | "ttl_unsupported"
  | "byok_required"
  | "all_in_cooldown";

export type PlanSkipReason =
  | "unconfigured"
  | "sessions_unsupported"
  | "budget_exceeded"
  | "not_pinned"
  | "not_in_race"
  | "byok_required"
  | "size_unsupported"
  | "image_unsupported"
  | "capabilities_unsupported"
  | "cooldown"
  | "not_in_chain";

/** Extra facts for one Provider's verdict in a plan. */
export type PlanWalkDetails = {
  size?: SandboxSize;
  supportedSizes?: SandboxSize[];
  image?: string;
  missing?: Capability[];
  cooldownUntil?: number | null;
  /** The Provider is in Cooldown but a pinned Provider or Race lane runs anyway. */
  inCooldown?: boolean;
};

/** Structured facts for a failed plan, matching the 422 error details. */
export type PlanFailureDetails = {
  size?: SandboxSize;
  image?: string;
  require?: Capability[];
  providers?: ProviderSupportedSizes[] | ProviderId[] | ProviderCapabilities[];
  ttlSeconds?: number;
  maxTtlSeconds?: number;
};

export interface PlanWalkEntry {
  providerId: ProviderId;
  providerName: string;
  verdict: "eligible" | "skipped";
  /** Why the Provider was skipped; absent when eligible. */
  reason?: PlanSkipReason;
  /** Extra facts for the verdict, such as the missing capabilities. */
  details?: PlanWalkDetails;
}

export interface PlanInput extends RoutingInput {
  kind: PlanKind;
  /** Race lanes; a Race is placeable only when every lane is eligible. */
  raceProviders?: ProviderId[];
  ttlSeconds?: number;
  maxTtlSeconds?: number;
  /**
   * Route only to the Providers in `byokProviders`; every other Provider is
   * skipped as `byok_required`. Mirrors Runs and Sessions created with BYOK
   * headers, and Sessions created with a `sessions:demo` key.
   */
  byokOnly?: boolean;
}

export interface PlanResult {
  ok: boolean;
  reason: PlanReason;
  message: string;
  kind: PlanKind;
  strategy: RoutingStrategy | "pinned" | "race";
  placement: CandidateDecision | null;
  fallbacks: CandidateDecision[];
  estimatedCostUsd: number;
  quickFallbackMs: number | null;
  walk: PlanWalkEntry[];
  /** Structured facts for a failed plan, matching the 422 error details. */
  details?: PlanFailureDetails;
}

const SESSION_PLAN_DEFAULT_SECONDS = 3600;
const SESSION_PLAN_MIN_SECONDS = 60;

const BYOK_REQUIRED_MESSAGE =
  "This request needs BYOK credentials. Send X-Kubik-<Provider>-Key headers (for example X-Kubik-Daytona-Key) or use an API key with the sessions scope.";

function walkProvider(
  provider: RoutingProviderSnapshot,
  input: PlanInput,
  byokSet: ReadonlySet<ProviderId>,
  budgetExhaustedForReal: boolean,
  chain: ReadonlySet<ProviderId> | null,
): PlanWalkEntry {
  const base = {
    providerId: provider.providerId,
    providerName: provider.name,
  };
  const skipped = (
    reason: PlanSkipReason,
    details?: PlanWalkDetails,
  ): PlanWalkEntry => ({
    ...base,
    verdict: "skipped",
    reason,
    ...(details ? { details } : {}),
  });

  const isRaceLane = input.kind === "race" && input.raceProviders !== undefined;
  if (isRaceLane) {
    if (!input.raceProviders?.includes(provider.providerId)) {
      return skipped("not_in_race");
    }
  } else if (
    input.pinnedProvider &&
    input.pinnedProvider !== provider.providerId
  ) {
    return skipped("not_pinned");
  }
  if (input.byokOnly && !byokSet.has(provider.providerId)) {
    return skipped("byok_required");
  }
  if (input.kind === "session" && !providerSupportsSessions(provider)) {
    return skipped("sessions_unsupported");
  }
  if (!isProviderConfigured(provider, byokSet)) {
    return skipped("unconfigured");
  }
  if (!isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal)) {
    return skipped("budget_exceeded");
  }
  if (!isProviderSizeSupported(provider, input.size)) {
    const table = providerSizeTable(provider);
    return skipped("size_unsupported", {
      ...(input.size ? { size: input.size } : {}),
      supportedSizes: table ? getSupportedSizes(table) : [],
    });
  }
  if (!isProviderImageSupported(provider, input.image)) {
    return skipped("image_unsupported", { image: input.image });
  }
  const missing = providerMissingCapabilities(provider, input.require);
  if (missing.length > 0) {
    return skipped("capabilities_unsupported", { missing });
  }
  const inCooldown = isProviderInCooldown(provider);
  // A pinned Provider and explicit Race lanes run through Cooldown, as a real submit does.
  const runsThroughCooldown =
    isRaceLane || input.pinnedProvider === provider.providerId;
  if (inCooldown && !runsThroughCooldown) {
    return skipped("cooldown", {
      cooldownUntil: provider.cooldownUntil,
    });
  }
  if (chain && !chain.has(provider.providerId)) {
    return skipped("not_in_chain");
  }
  return {
    ...base,
    verdict: "eligible",
    ...(inCooldown
      ? {
          details: {
            inCooldown: true,
            cooldownUntil: provider.cooldownUntil,
          },
        }
      : {}),
  };
}

/**
 * Pure forecast of routing for one request: which Provider would take it, what
 * would back it up, what it would cost, and why each other Provider was
 * skipped. Never throws; an unplaceable request returns `ok: false` with a
 * structured reason that matches the 422 error code the real submit returns.
 */
export function computePlan(rawInput: PlanInput): PlanResult {
  const isRace = rawInput.kind === "race" && Boolean(rawInput.raceProviders);
  const lanes = isRace ? [...new Set(rawInput.raceProviders)] : [];
  const input: PlanInput = isRace
    ? { ...rawInput, raceProviders: lanes }
    : rawInput;
  const byokSet = new Set<ProviderId>(input.byokProviders ?? []);
  const byokOnly = Boolean(input.byokOnly);
  const budgetExhaustedForReal = Boolean(input.budgetExhaustedForReal);
  // The Providers a real submit would route over; the walk still lists every Provider.
  const pool = input.providers.filter(
    (provider) =>
      (input.kind !== "session" || providerSupportsSessions(provider)) &&
      (!byokOnly || byokSet.has(provider.providerId)),
  );
  const strategy: PlanResult["strategy"] = isRace
    ? "race"
    : input.pinnedProvider
      ? "pinned"
      : input.policy.strategy;
  const chain =
    !isRace &&
    !input.pinnedProvider &&
    input.policy.strategy === "failover_chain"
      ? new Set<ProviderId>(input.policy.chain)
      : null;
  const expectedSeconds =
    input.kind === "session"
      ? Math.max(
          SESSION_PLAN_MIN_SECONDS,
          input.ttlSeconds ??
            input.expectedSeconds ??
            Math.min(
              SESSION_PLAN_DEFAULT_SECONDS,
              input.maxTtlSeconds ?? SESSION_PLAN_DEFAULT_SECONDS,
            ),
        )
      : Math.max(1, input.expectedSeconds ?? 5);

  const walk = input.providers.map((provider) =>
    walkProvider(provider, input, byokSet, budgetExhaustedForReal, chain),
  );

  const fail = (
    reason: Exclude<PlanReason, "ok">,
    message: string,
    details?: PlanFailureDetails,
  ): PlanResult => ({
    ok: false,
    reason,
    message,
    kind: input.kind,
    strategy,
    placement: null,
    fallbacks: [],
    estimatedCostUsd: 0,
    quickFallbackMs: null,
    walk,
    ...(details ? { details } : {}),
  });

  if (byokOnly && byokSet.size === 0) {
    return fail("byok_required", BYOK_REQUIRED_MESSAGE);
  }

  if (
    input.kind === "session" &&
    input.ttlSeconds !== undefined &&
    input.maxTtlSeconds !== undefined &&
    input.ttlSeconds > input.maxTtlSeconds
  ) {
    return fail(
      "ttl_unsupported",
      `ttlSeconds ${input.ttlSeconds} exceeds the maximum of ${input.maxTtlSeconds}`,
      { ttlSeconds: input.ttlSeconds, maxTtlSeconds: input.maxTtlSeconds },
    );
  }

  if (isRace) {
    if (lanes.length < 2 || lanes.length > 4) {
      return fail(
        "no_provider",
        "A race requires between 2 and 4 distinct providers",
      );
    }
    const blocked = walk.find(
      (entry) =>
        lanes.includes(entry.providerId) &&
        entry.verdict === "skipped" &&
        entry.reason !== "not_in_chain",
    );
    if (blocked) {
      return failFromSkip(blocked);
    }
  }

  function failFromSkip(entry: PlanWalkEntry): PlanResult {
    switch (entry.reason) {
      case "sessions_unsupported":
        return fail(
          "no_provider",
          `Provider "${entry.providerName}" does not support Sessions`,
        );
      case "byok_required":
        return fail(
          "byok_required",
          input.kind === "session"
            ? `Provider "${entry.providerName}" needs BYOK credentials for this request. Send its X-Kubik-<Provider>-Key headers or use an API key with the sessions scope.`
            : `Provider "${entry.providerName}" needs BYOK credentials for this request. Send its X-Kubik-<Provider>-Key headers, or send no BYOK headers to use shared keys.`,
        );
      case "size_unsupported":
        return fail(
          "size_unsupported",
          `Provider "${entry.providerName}" does not support size "${input.size}"`,
          buildSizeUnsupportedDetails(
            pool,
            input.size ?? "small",
            input.byokProviders,
          ),
        );
      case "image_unsupported":
        return fail(
          "image_unsupported",
          `Provider "${entry.providerName}" does not support custom images`,
          {
            ...(input.image ? { image: input.image } : {}),
            providers: pool
              .filter((p) => resolveProviderImageKind(p) === "oci")
              .map((p) => p.providerId),
          },
        );
      case "capabilities_unsupported":
        return fail(
          "capabilities_unsupported",
          `Provider "${entry.providerName}" does not support required capabilities: ${providerMissingCapabilities(
            pool.find((p) => p.providerId === entry.providerId) ?? pool[0],
            input.require,
          ).join(", ")}`,
          buildCapabilitiesUnsupportedDetails(
            pool,
            input.require ?? [],
            input.byokProviders,
          ),
        );
      case "budget_exceeded":
        return fail(
          "budget_exceeded",
          "Daily real-provider budget reached; provide BYOK keys to continue.",
        );
      case "cooldown":
        return fail(
          "all_in_cooldown",
          `Provider "${entry.providerName}" is currently in cooldown`,
        );
      default:
        return fail(
          "no_provider",
          `Provider "${entry.providerName}" is unavailable`,
        );
    }
  }

  const candidates = isRace
    ? lanes
        .map((providerId) => pool.find((p) => p.providerId === providerId))
        .filter((p): p is RoutingProviderSnapshot => p !== undefined)
        .map((p) => toCandidateDecision(p, expectedSeconds, input.size))
    : selectCandidates({ ...input, providers: pool, expectedSeconds });

  if (
    candidates.length === 0 ||
    (isRace && candidates.length !== lanes.length)
  ) {
    return failFromFunnel();
  }

  function failFromFunnel(): PlanResult {
    if (input.pinnedProvider) {
      const pinned = walk.find((e) => e.providerId === input.pinnedProvider);
      if (pinned?.verdict === "skipped") {
        return failFromSkip(pinned);
      }
      return fail(
        "no_provider",
        `Pinned provider "${input.pinnedProvider}" is unavailable`,
      );
    }
    if (pool.length === 0) {
      return fail("no_provider", "No providers available");
    }
    const configured = pool.filter((p) => isProviderConfigured(p, byokSet));
    if (configured.length === 0) {
      return fail("no_provider", "No configured providers available");
    }
    const budgetAllowed = configured.filter((p) =>
      isProviderBudgetAllowed(p, byokSet, budgetExhaustedForReal),
    );
    if (budgetAllowed.length === 0) {
      return fail(
        "budget_exceeded",
        "Daily real-provider budget reached; provide BYOK keys to continue.",
      );
    }
    const sizeMatched = budgetAllowed.filter((p) =>
      isProviderSizeSupported(p, input.size),
    );
    if (input.size && sizeMatched.length === 0) {
      return fail(
        "size_unsupported",
        `No configured providers support size "${input.size}"`,
        buildSizeUnsupportedDetails(pool, input.size, input.byokProviders),
      );
    }
    const imageMatched = sizeMatched.filter((p) =>
      isProviderImageSupported(p, input.image),
    );
    if (input.image && imageMatched.length === 0) {
      return fail(
        "image_unsupported",
        "No configured providers support custom images",
        {
          image: input.image,
          providers: pool
            .filter((p) => resolveProviderImageKind(p) === "oci")
            .map((p) => p.providerId),
        },
      );
    }
    const capabilityMatched = imageMatched.filter((p) =>
      isProviderCapabilitiesSupported(p, input.require),
    );
    if (input.require?.length && capabilityMatched.length === 0) {
      return fail(
        "capabilities_unsupported",
        `No configured providers support required capabilities: ${input.require.join(", ")}`,
        buildCapabilitiesUnsupportedDetails(
          pool,
          input.require,
          input.byokProviders,
        ),
      );
    }
    if (capabilityMatched.every((p) => isProviderInCooldown(p))) {
      return fail(
        "all_in_cooldown",
        "All configured providers that fit the request are currently in cooldown",
      );
    }
    return fail(
      "no_provider",
      "No eligible providers match the active failover chain",
    );
  }

  const [primary, ...fallbacks] = candidates;
  const quickFallbackMs =
    !isRace &&
    !input.pinnedProvider &&
    input.policy.strategy === "failover_chain"
      ? input.policy.quickFallbackMs
      : null;
  const estimatedCostUsd = isRace
    ? Number(
        candidates.reduce((sum, c) => sum + c.estimatedCostUsd, 0).toFixed(6),
      )
    : primary.estimatedCostUsd;

  return {
    ok: true,
    reason: "ok",
    message: isRace
      ? `Race runs ${candidates.length} lanes in parallel`
      : buildSelectionReason(
          input.pinnedProvider ? "pinned" : input.policy.strategy,
        ),
    kind: input.kind,
    strategy,
    placement: primary,
    fallbacks,
    estimatedCostUsd,
    quickFallbackMs,
    walk,
  };
}
