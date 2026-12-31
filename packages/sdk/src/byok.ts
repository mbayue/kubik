/**
 * Declarative BYOK credential schema for every Kubik surface.
 *
 * `SPEC_TABLE` is the single source of truth for each cloud Provider's BYOK
 * fields: credential key, HTTP header, environment variables, and whether a
 * partial set is rejected. The SDK client, Convex, the MCP server and Worker,
 * the CLI, the OpenAPI generator and the Console all derive from it, so adding
 * a Provider means adding one entry here.
 *
 * Zero runtime dependencies: only standard JS, so it runs unchanged in Node
 * 20+, Bun, Convex V8, Cloudflare Workers, and browsers.
 */

/**
 * The Archil regions whose control plane runs sandboxes. A key only works in
 * the region it was created in, so the region is part of the credential.
 */
export const ARCHIL_SANDBOX_REGIONS = [
  "aws-us-east-1",
  "aws-us-west-2",
  "aws-eu-west-1",
] as const;

interface FieldShape {
  readonly key: string;
  /** HTTP request header carrying this field. */
  readonly header: string;
  /** Explicit Remote BYOK variable read by the MCP server and CLI. */
  readonly remoteEnv: string;
  /** The Provider's own variable, used standalone and as ambient fallback. */
  readonly standaloneEnv: string;
  /** The Provider counts as configured only when every required field is set. */
  readonly required: boolean;
  /** The value is a credential and is scrubbed wherever it could be echoed. */
  readonly secret: boolean;
  /** Not a credential, but still scrubbed from backend and telemetry output. */
  readonly identifier?: boolean;
  /** Names an optional field in "required when <label> is set" messages. */
  readonly label?: string;
}

interface SpecShape {
  readonly providerId: string;
  /** Human label for the Provider product. */
  readonly displayName: string;
  /** Brand used in BYOK labels and error messages. */
  readonly shortName: string;
  readonly fields: readonly FieldShape[];
  /**
   * Whether HTTP and Convex answer a partial set with `bad_request` rather
   * than treating the Provider as unconfigured. Explicit Remote BYOK
   * environment variables reject every partial set regardless.
   */
  readonly rejectPartial: boolean;
  /** The `bad_request` message used when `rejectPartial` is set. */
  readonly partialMessage?: string;
}

const SPEC_TABLE = [
  {
    providerId: "daytona",
    displayName: "Daytona",
    shortName: "Daytona",
    rejectPartial: false,
    fields: [
      {
        key: "daytonaApiKey",
        header: "X-Kubik-Daytona-Key",
        remoteEnv: "KUBIK_BYOK_DAYTONA_API_KEY",
        standaloneEnv: "DAYTONA_API_KEY",
        required: true,
        secret: true,
      },
    ],
  },
  {
    providerId: "blaxel",
    displayName: "Blaxel",
    shortName: "Blaxel",
    rejectPartial: false,
    fields: [
      {
        key: "blaxelApiKey",
        header: "X-Kubik-Blaxel-Key",
        remoteEnv: "KUBIK_BYOK_BL_API_KEY",
        standaloneEnv: "BL_API_KEY",
        required: true,
        secret: true,
      },
      {
        key: "blaxelWorkspace",
        header: "X-Kubik-Blaxel-Workspace",
        remoteEnv: "KUBIK_BYOK_BL_WORKSPACE",
        standaloneEnv: "BL_WORKSPACE",
        required: true,
        secret: false,
        identifier: true,
      },
    ],
  },
  {
    providerId: "instabox",
    displayName: "InstaBox",
    shortName: "InstaBox",
    rejectPartial: false,
    fields: [
      {
        key: "instaboxApiKey",
        header: "X-Kubik-Instabox-Key",
        remoteEnv: "KUBIK_BYOK_INSTABOX_API_KEY",
        standaloneEnv: "INSTABOX_API_KEY",
        required: true,
        secret: true,
      },
    ],
  },
  {
    providerId: "boxd",
    displayName: "Boxd",
    shortName: "Boxd",
    rejectPartial: false,
    fields: [
      {
        key: "boxdApiKey",
        header: "X-Kubik-Boxd-Key",
        remoteEnv: "KUBIK_BYOK_BOXD_API_KEY",
        standaloneEnv: "BOXD_API_KEY",
        required: true,
        secret: true,
      },
      {
        key: "boxdRegion",
        header: "X-Kubik-Boxd-Region",
        remoteEnv: "KUBIK_BYOK_BOXD_REGION",
        standaloneEnv: "BOXD_REGION",
        required: false,
        secret: false,
        label: "region",
      },
    ],
  },
  {
    providerId: "luxor",
    displayName: "Luxor",
    shortName: "Luxor",
    rejectPartial: false,
    fields: [
      {
        key: "luxorApiKey",
        header: "X-Kubik-Luxor-Key",
        remoteEnv: "KUBIK_BYOK_LUXOR_API_KEY",
        standaloneEnv: "LUXOR_API_KEY",
        required: true,
        secret: true,
      },
    ],
  },
  {
    providerId: "modal",
    displayName: "Modal",
    shortName: "Modal",
    rejectPartial: true,
    partialMessage:
      "Modal BYOK requires both a non-empty token ID and token secret.",
    fields: [
      {
        key: "modalTokenId",
        header: "X-Kubik-Modal-Token-Id",
        remoteEnv: "KUBIK_BYOK_MODAL_TOKEN_ID",
        standaloneEnv: "MODAL_TOKEN_ID",
        required: true,
        secret: true,
      },
      {
        key: "modalTokenSecret",
        header: "X-Kubik-Modal-Token-Secret",
        remoteEnv: "KUBIK_BYOK_MODAL_TOKEN_SECRET",
        standaloneEnv: "MODAL_TOKEN_SECRET",
        required: true,
        secret: true,
      },
      {
        key: "modalEnvironment",
        header: "X-Kubik-Modal-Environment",
        remoteEnv: "KUBIK_BYOK_MODAL_ENVIRONMENT",
        standaloneEnv: "MODAL_ENVIRONMENT",
        required: false,
        secret: false,
        label: "environment",
      },
    ],
  },
  {
    providerId: "vercel",
    displayName: "Vercel Sandbox",
    shortName: "Vercel",
    // The Vercel SDK fills a partial set from the operator's environment, so
    // one is rejected instead of being completed or passed on.
    rejectPartial: true,
    partialMessage:
      "Vercel BYOK requires a non-empty token, team ID and project ID together.",
    fields: [
      {
        key: "vercelToken",
        header: "X-Kubik-Vercel-Token",
        remoteEnv: "KUBIK_BYOK_VERCEL_TOKEN",
        standaloneEnv: "VERCEL_TOKEN",
        required: true,
        secret: true,
      },
      {
        key: "vercelTeamId",
        header: "X-Kubik-Vercel-Team-Id",
        remoteEnv: "KUBIK_BYOK_VERCEL_TEAM_ID",
        standaloneEnv: "VERCEL_TEAM_ID",
        required: true,
        secret: false,
        identifier: true,
      },
      {
        key: "vercelProjectId",
        header: "X-Kubik-Vercel-Project-Id",
        remoteEnv: "KUBIK_BYOK_VERCEL_PROJECT_ID",
        standaloneEnv: "VERCEL_PROJECT_ID",
        required: true,
        secret: false,
        identifier: true,
      },
    ],
  },
  {
    providerId: "sprites",
    displayName: "Fly.io Sprites",
    shortName: "Fly.io Sprites",
    rejectPartial: false,
    fields: [
      {
        key: "spritesToken",
        header: "X-Kubik-Sprites-Key",
        remoteEnv: "KUBIK_BYOK_SPRITES_KEY",
        standaloneEnv: "SPRITES_TOKEN",
        required: true,
        secret: true,
      },
    ],
  },
  {
    providerId: "archil",
    displayName: "Archil",
    shortName: "Archil",
    // A key is bound to its region and the SDK would fill a missing field
    // from the operator's environment, so a partial set is rejected.
    rejectPartial: true,
    partialMessage:
      "Archil BYOK requires a non-empty API key and region together.",
    fields: [
      {
        key: "archilApiKey",
        header: "X-Kubik-Archil-Key",
        remoteEnv: "KUBIK_BYOK_ARCHIL_KEY",
        standaloneEnv: "ARCHIL_API_KEY",
        required: true,
        secret: true,
      },
      {
        key: "archilRegion",
        header: "X-Kubik-Archil-Region",
        remoteEnv: "KUBIK_BYOK_ARCHIL_REGION",
        standaloneEnv: "ARCHIL_REGION",
        required: true,
        secret: false,
      },
    ],
  },
  {
    providerId: "boat",
    displayName: "boat.dev",
    shortName: "boat.dev",
    rejectPartial: false,
    fields: [
      {
        key: "boatApiKey",
        header: "X-Kubik-Boat-Key",
        remoteEnv: "KUBIK_BYOK_BOAT_API_KEY",
        standaloneEnv: "BOAT_API_KEY",
        required: true,
        secret: true,
      },
    ],
  },
  {
    providerId: "smolmachines",
    displayName: "Smol Machines",
    shortName: "Smol Machines",
    rejectPartial: false,
    fields: [
      {
        key: "smolmachinesApiKey",
        header: "X-Kubik-Smolmachines-Key",
        remoteEnv: "KUBIK_BYOK_SMOLMACHINES_API_KEY",
        standaloneEnv: "SMOL_CLOUD_TOKEN",
        required: true,
        secret: true,
      },
    ],
  },
] as const satisfies readonly SpecShape[];

type TableField = (typeof SPEC_TABLE)[number]["fields"][number];

/** Cloud Providers that accept BYOK credentials. */
export type ByokProviderId = (typeof SPEC_TABLE)[number]["providerId"];
/** Every BYOK credential field name. */
export type ByokCredentialKey = TableField["key"];
/** Every Provider environment variable that carries a BYOK field. */
export type ByokStandaloneEnvKey = TableField["standaloneEnv"];
/** A (possibly partial) set of BYOK credentials. */
export type ByokCredentials = { [Key in ByokCredentialKey]?: string };

export interface ByokFieldSpec extends FieldShape {
  readonly key: ByokCredentialKey;
  readonly standaloneEnv: ByokStandaloneEnvKey;
}

export interface ByokProviderSpec extends SpecShape {
  readonly providerId: ByokProviderId;
  readonly fields: readonly ByokFieldSpec[];
}

export const PROVIDER_BYOK_SPECS: readonly ByokProviderSpec[] = SPEC_TABLE;

const FIELDS: readonly ByokFieldSpec[] = PROVIDER_BYOK_SPECS.flatMap(
  (spec) => spec.fields,
);

export const BYOK_CREDENTIAL_KEYS: readonly ByokCredentialKey[] = FIELDS.map(
  (field) => field.key,
);

export const BYOK_HTTP_HEADERS: readonly string[] = FIELDS.map(
  (field) => field.header,
);

/** The BYOK part of an `Access-Control-Allow-Headers` value. */
export const BYOK_CORS_ALLOW_HEADERS: string = BYOK_HTTP_HEADERS.join(", ");

export const BYOK_HEADER_ENTRIES: ReadonlyArray<
  readonly [key: ByokCredentialKey, header: string, secret: boolean]
> = FIELDS.map((field) => [field.key, field.header, field.secret] as const);

export const BYOK_REMOTE_ENV_VARS: readonly string[] = FIELDS.map(
  (field) => field.remoteEnv,
);

export const BYOK_STANDALONE_ENV_KEYS: readonly ByokStandaloneEnvKey[] =
  FIELDS.map((field) => field.standaloneEnv);

/** Environment variables whose values are credentials, for redaction lists. */
export const BYOK_SECRET_ENV_KEYS: readonly string[] = [
  ...FIELDS.filter((field) => field.secret).map((field) => field.standaloneEnv),
  ...FIELDS.filter((field) => field.secret).map((field) => field.remoteEnv),
];

export function getProviderByokSpec(
  providerId: string,
): ByokProviderSpec | undefined {
  return PROVIDER_BYOK_SPECS.find((spec) => spec.providerId === providerId);
}

export function getProviderByokHeaderNames(providerId: string): string[] {
  return (
    getProviderByokSpec(providerId)?.fields.map((field) => field.header) ?? []
  );
}

function isComplete(spec: ByokProviderSpec, creds: ByokCredentials): boolean {
  return spec.fields.every(
    (field) => !field.required || Boolean(creds[field.key]?.trim()),
  );
}

/** Providers whose required fields are all present, in table order. */
export function getConfiguredByokProviders(
  creds: ByokCredentials,
): ByokProviderId[] {
  return PROVIDER_BYOK_SPECS.filter((spec) => isComplete(spec, creds)).map(
    (spec) => spec.providerId,
  );
}

/**
 * Reports whether a Provider's BYOK credentials are usable, driven entirely
 * by the spec table: caller fields win whole and are never completed from
 * the environment, `byokOnly` blocks every fallback, and otherwise the
 * Provider's own environment variables must complete the set on their own.
 */
export function isByokProviderConfigured(
  id: ByokProviderId,
  creds?: ByokCredentials & { byokOnly?: boolean },
  env: Readonly<Record<string, string | undefined>> = {},
): boolean {
  const spec = getProviderByokSpec(id);
  if (!spec) return false;
  // Any caller field means the caller supplied this Provider's set, which is
  // then used whole and never completed from the environment.
  const callerSupplied =
    creds !== undefined &&
    spec.fields.some((field) => creds[field.key]?.trim());
  if (callerSupplied) {
    return isComplete(spec, creds);
  }
  if (creds?.byokOnly) return false;
  const envCreds: ByokCredentials = {};
  for (const field of spec.fields) {
    const value = env[field.standaloneEnv]?.trim();
    if (value) envCreds[field.key] = value;
  }
  return isComplete(spec, envCreds);
}

/** 400 `bad_request` message for a BYOK Run submitted with `wait: false`, shared by every surface. */
export const BYOK_RUN_REQUIRES_WAIT_MESSAGE =
  "BYOK Runs require wait: true. Kubik never persists BYOK credentials in scheduled jobs, so the Run executes while the request is open.";

export const BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE =
  "BYOK credentials must include a complete set for at least one Provider (for example, Blaxel needs both an API key and a workspace).";

export type ByokValidationResult =
  | { ok: true; configuredProviders: ByokProviderId[] }
  | { ok: false; providerId: ByokProviderId; message: string };

/**
 * Reject partial sets for `rejectPartial` Providers. Any defined field counts
 * as supplied, so an empty string is a partial set, not an absent one.
 */
export function validateByokCredentials(
  creds: ByokCredentials,
): ByokValidationResult {
  for (const spec of PROVIDER_BYOK_SPECS) {
    if (
      spec.rejectPartial &&
      spec.fields.some((field) => creds[field.key] !== undefined) &&
      !isComplete(spec, creds)
    ) {
      return {
        ok: false,
        providerId: spec.providerId,
        message:
          spec.partialMessage ?? `${spec.shortName} BYOK set is incomplete.`,
      };
    }
  }
  return { ok: true, configuredProviders: getConfiguredByokProviders(creds) };
}

/** Keep the known fields that are non-empty strings, trimmed. */
export function normalizeByokCredentials(
  raw: Readonly<Record<string, unknown>> | ByokCredentials,
): ByokCredentials {
  const source = raw as Readonly<Record<string, unknown>>;
  const credentials: ByokCredentials = {};
  for (const key of BYOK_CREDENTIAL_KEYS) {
    const value = source[key];
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (trimmed) credentials[key] = trimmed;
  }
  return credentials;
}

/** Request headers for the non-empty fields of `creds`. */
export function buildByokHeaders(
  creds?: ByokCredentials,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!creds) return headers;
  for (const [key, header] of BYOK_HEADER_ENTRIES) {
    const trimmed = creds[key]?.trim();
    if (trimmed) headers[header] = trimmed;
  }
  return headers;
}

export interface ExtractedByokHeaders {
  /** Every non-empty field received, including those of partial sets. */
  credentials: ByokCredentials;
  configuredProviders: ByokProviderId[];
  hasAnyHeader: boolean;
  /** Set when a `rejectPartial` Provider received a partial set. */
  error?: { providerId: ByokProviderId; message: string };
}

export function extractByokHeaders(
  getHeader: (name: string) => string | null | undefined,
): ExtractedByokHeaders {
  const received: ByokCredentials = {};
  for (const spec of PROVIDER_BYOK_SPECS) {
    for (const field of spec.fields) {
      const value = getHeader(field.header)?.trim();
      // A header sent empty still counts against a `rejectPartial` set.
      if (value !== undefined && (value || spec.rejectPartial)) {
        received[field.key] = value;
      }
    }
  }
  const validation = validateByokCredentials(received);
  const credentials = normalizeByokCredentials(received);
  return {
    credentials,
    configuredProviders: getConfiguredByokProviders(credentials),
    hasAnyHeader: Object.keys(credentials).length > 0,
    ...(validation.ok
      ? {}
      : {
          error: {
            providerId: validation.providerId,
            message: validation.message,
          },
        }),
  };
}

/** The 400 `bad_request` a surface raises for a rejected request BYOK source. */
export class ByokRequestError extends Error {
  /** The Provider whose partial set was rejected, when one is to blame. */
  readonly providerId?: ByokProviderId;

  constructor(message: string, providerId?: ByokProviderId) {
    super(message);
    this.name = "ByokRequestError";
    this.providerId = providerId;
  }
}

/** One request's resolved BYOK credentials and the Providers they unlock. */
export interface ResolvedRequestByok {
  credentials: ByokCredentials & { readonly byokOnly: true };
  configuredProviders: ByokProviderId[];
}

/**
 * Resolves the BYOK source of one request: a `ByokCredentials` object or a
 * `(headerName) => string | null | undefined` header getter. Returns
 * `undefined` when the request carries no BYOK input. Throws
 * `ByokRequestError` with the 400 `bad_request` message for a partial
 * `rejectPartial` set and, unless `requireComplete` is false, for a set that
 * completes no Provider.
 */
export function resolveRequestByok(
  source:
    | ByokCredentials
    | ((headerName: string) => string | null | undefined)
    | undefined,
  opts: { readonly requireComplete?: boolean } = {},
): ResolvedRequestByok | undefined {
  if (source === undefined) return undefined;
  const requireComplete = opts.requireComplete !== false;
  if (typeof source === "function") {
    const extracted = extractByokHeaders(source);
    if (extracted.error) {
      throw new ByokRequestError(
        extracted.error.message,
        extracted.error.providerId,
      );
    }
    if (!extracted.hasAnyHeader) return undefined;
    if (requireComplete && extracted.configuredProviders.length === 0) {
      throw new ByokRequestError(BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE);
    }
    return {
      credentials: { ...extracted.credentials, byokOnly: true },
      configuredProviders: extracted.configuredProviders,
    };
  }
  // Validate before normalizing so explicitly empty fields still count toward partial sets.
  const validation = validateByokCredentials(source);
  if (!validation.ok) {
    throw new ByokRequestError(validation.message, validation.providerId);
  }
  const credentials = normalizeByokCredentials(source);
  if (requireComplete && validation.configuredProviders.length === 0) {
    throw new ByokRequestError(BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE);
  }
  if (Object.keys(credentials).length === 0 && !requireComplete) {
    return undefined;
  }
  return {
    credentials: { ...credentials, byokOnly: true },
    configuredProviders: validation.configuredProviders,
  };
}

/**
 * `remote` reads only the explicit `KUBIK_BYOK_*` variables, `ambient` falls
 * back to the Provider's own variables, and `standalone` reads only those.
 */
export type ByokEnvMode = "remote" | "ambient" | "standalone";

export interface ExtractedByokEnv {
  credentials: ByokCredentials;
  configuredProviders: ByokProviderId[];
  /** Set for a partial Remote BYOK set. Standalone mode never rejects one. */
  error?: { providerId: ByokProviderId; message: string; hint: string };
}

function joinNames(names: readonly string[]): string {
  return names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function describePartialEnv(
  spec: ByokProviderSpec,
  creds: ByokCredentials,
  ambient: boolean,
): { message: string; hint: string } | undefined {
  const supplied = spec.fields.filter((field) => creds[field.key]);
  if (supplied.length === 0 || isComplete(spec, creds)) return undefined;
  const required = spec.fields.filter((field) => field.required);
  const prefix = `Incomplete ${spec.shortName} Remote BYOK configuration:`;
  if (supplied.some((field) => field.required)) {
    const vars = joinNames(
      required.map((field) =>
        ambient ? `${field.remoteEnv}/${field.standaloneEnv}` : field.remoteEnv,
      ),
    );
    return {
      message: `${prefix} ${vars} must be set together.`,
      hint:
        required.length === 2
          ? `Set both ${vars} or unset the partial pair.`
          : `Set all of ${vars}, or unset them all.`,
    };
  }
  const vars = joinNames(
    required.map((field) =>
      ambient
        ? `${field.remoteEnv} (or ${field.standaloneEnv})`
        : field.remoteEnv,
    ),
  );
  const verb = required.length === 1 ? "is" : "are";
  return {
    message: `${prefix} ${vars} ${verb} required when ${spec.shortName} ${supplied[0].label ?? "option"} is set.`,
    hint: `Set ${vars} alongside ${supplied[0].remoteEnv}.`,
  };
}

export function extractByokFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  mode: ByokEnvMode,
): ExtractedByokEnv {
  const read = (name: string) => env[name]?.trim() || undefined;
  const credentials: ByokCredentials = {};
  for (const field of FIELDS) {
    const value =
      mode === "standalone"
        ? read(field.standaloneEnv)
        : (read(field.remoteEnv) ??
          (mode === "ambient" ? read(field.standaloneEnv) : undefined));
    if (value !== undefined) credentials[field.key] = value;
  }
  const result: ExtractedByokEnv = {
    credentials,
    configuredProviders: getConfiguredByokProviders(credentials),
  };
  if (mode === "standalone") return result;
  for (const spec of PROVIDER_BYOK_SPECS) {
    const partial = describePartialEnv(spec, credentials, mode === "ambient");
    if (partial) {
      return {
        ...result,
        error: { providerId: spec.providerId, ...partial },
      };
    }
  }
  return result;
}

/**
 * Trimmed credential values to scrub by exact match. `includeIdentifiers` adds
 * workspace, team and project IDs for backend and telemetry redaction.
 */
export function collectByokSecretValues(
  creds?: ByokCredentials,
  options: { includeIdentifiers?: boolean } = {},
): string[] {
  const values: string[] = [];
  for (const field of FIELDS) {
    if (!field.secret && !(options.includeIdentifiers && field.identifier)) {
      continue;
    }
    const trimmed = creds?.[field.key]?.trim();
    if (trimmed) values.push(trimmed);
  }
  return values;
}
