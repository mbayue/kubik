import type {
  KillRunResult,
  ProviderInfo,
  RaceCreated,
  RaceDetail,
  Plan,
  PreviewUrl,
  RoutePreview,
  RunDetail,
  RunLogEntry,
  RunSubmitted,
  SessionCloseResult,
  SessionCommandDetail,
  SessionCommandKillResult,
  SessionCommandStarted,
  SessionDetail,
  SessionExecResult,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionUploadResult,
} from "@kubik-dev/sdk/remote";
import { CHARACTER_LIMIT, DOCKER_NOTICE, SANDBOX_SIZES } from "./constants.js";
import { formatToolError } from "./errors.js";
import { redactDeep, redactSensitiveText } from "./redact.js";

/** Supported tool output formats. */
export type ResponseFormat = "markdown" | "json";

/** Names-only view of a Session or Session Command `env` / `secrets` payload. */
export interface SessionEnvNames {
  envNames?: readonly string[];
  secretNames?: readonly string[];
}

/**
 * Render variable names (never values) for a Session or Session Command.
 * Returns no lines when the payload carried neither `env` nor `secrets`.
 */
export function formatSessionEnvNamesLines(
  names: SessionEnvNames | undefined,
): string[] {
  const envNames = names?.envNames ?? [];
  const secretNames = names?.secretNames ?? [];
  return [
    ...(envNames.length > 0
      ? [`- Env vars: ${envNames.map((name) => `\`${name}\``).join(", ")}`]
      : []),
    ...(secretNames.length > 0
      ? [
          `- Secret names: ${secretNames.map((name) => `\`${name}\``).join(", ")}`,
        ]
      : []),
  ];
}

/** MCP tool text result (plus optional structuredContent in JSON mode). */
export type FormattedToolResult =
  | {
      content: Array<{ type: "text"; text: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: false;
    }
  | {
      content: Array<{ type: "text"; text: string }>;
      isError: true;
    };

/** Execute a tool handler and convert any thrown error into a redacted `isError: true` result. */
export async function executeTool(
  knownSecrets: readonly string[] | undefined,
  fn: () => Promise<FormattedToolResult>,
): Promise<FormattedToolResult> {
  try {
    return await fn();
  } catch (error) {
    return {
      isError: true,
      content: [{ type: "text", text: formatToolError(error, knownSecrets) }],
    };
  }
}

function capNestedStrings(value: unknown, maxStrLen: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxStrLen) {
      return value;
    }
    if (maxStrLen <= 20) {
      return value.slice(0, maxStrLen);
    }
    return `${value.slice(0, maxStrLen - 15)}... [truncated]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => capNestedStrings(item, maxStrLen));
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = capNestedStrings(v, maxStrLen);
      }
      return out;
    }
  }
  return value;
}

function shrinkLargestArray(value: unknown): boolean {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (
        item !== null &&
        typeof item === "object" &&
        shrinkLargestArray(item)
      ) {
        return true;
      }
    }
    return false;
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["logs", "commands", "attempts", "items", "lanes"]) {
      const arr = obj[key];
      if (Array.isArray(arr) && arr.length > 0) {
        obj[key] =
          arr.length === 1 ? [] : arr.slice(0, Math.floor(arr.length / 2));
        return true;
      }
    }
    for (const v of Object.values(obj)) {
      if (v !== null && typeof v === "object" && shrinkLargestArray(v)) {
        return true;
      }
    }
  }
  return false;
}

function boundJsonPayloadToLimit<T extends object>(
  payload: T,
  maxChars = CHARACTER_LIMIT,
): T {
  if (JSON.stringify(payload, null, 2).length <= maxChars) {
    return payload;
  }

  let candidate: Record<string, unknown> = {
    ...(payload as Record<string, unknown>),
    responseTruncated: true,
  };
  for (const strLimit of [4_000, 1_000, 256, 64, 24]) {
    candidate = {
      ...(capNestedStrings(payload, strLimit) as Record<string, unknown>),
      responseTruncated: true,
    };
    if (JSON.stringify(candidate, null, 2).length <= maxChars) {
      return candidate as T;
    }
  }

  for (let i = 0; i < 64; i += 1) {
    if (!shrinkLargestArray(candidate)) {
      break;
    }
    if (JSON.stringify(candidate, null, 2).length <= maxChars) {
      return candidate as T;
    }
  }

  return candidate as T;
}

/** Build either Markdown-only text or JSON text + matching `structuredContent`. */
export function buildToolResponse<T extends object>(
  format: ResponseFormat,
  data: T,
  renderMarkdown: (value: T) => string,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safeData = redactDeep(data, knownSecrets);
  if (format === "json") {
    const boundedData = boundJsonPayloadToLimit(safeData, CHARACTER_LIMIT);
    return {
      content: [{ type: "text", text: JSON.stringify(boundedData, null, 2) }],
      structuredContent: boundedData as Record<string, unknown>,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: truncateString(renderMarkdown(safeData), CHARACTER_LIMIT).text,
      },
    ],
  };
}

/** Truncate text cleanly at `maxChars` with an explicit omission notice. */
export function truncateString(
  value: string,
  maxChars: number,
): { text: string; truncated: boolean; omittedChars: number } {
  if (value.length <= maxChars) {
    return { text: value, truncated: false, omittedChars: 0 };
  }
  const reserve = 80;
  const keep = Math.max(0, maxChars - reserve);
  const omitted = value.length - keep;
  const notice = `\n[... truncated ${omitted} chars ...]`;
  return {
    text: `${value.slice(0, keep)}${notice}`,
    truncated: true,
    omittedChars: omitted,
  };
}

function fitStringToJsonBudget<T extends object>(
  buildPayload: (text: string, truncated: boolean) => T,
  raw: string,
  encoding: "utf8" | "base64" = "utf8",
  maxTotalChars = CHARACTER_LIMIT,
): { payload: T; text: string; truncated: boolean } {
  const initialPayload = buildPayload(raw, false);
  if (JSON.stringify(initialPayload, null, 2).length <= maxTotalChars) {
    return { payload: initialPayload, text: raw, truncated: false };
  }

  const sliceForLen = (len: number): string => {
    if (encoding === "base64") {
      const aligned = Math.floor(Math.max(0, len) / 4) * 4;
      return raw.slice(0, aligned);
    }
    const keep = Math.max(0, len);
    const omitted = raw.length - keep;
    return `${raw.slice(0, keep)}\n[... truncated ${omitted} chars ...]`;
  };

  let lo = 0;
  let hi = raw.length;
  let bestText = sliceForLen(0);
  let bestPayload = buildPayload(bestText, true);

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidateText = sliceForLen(mid);
    const candidatePayload = buildPayload(candidateText, true);
    if (JSON.stringify(candidatePayload, null, 2).length <= maxTotalChars) {
      bestText = candidateText;
      bestPayload = candidatePayload;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return { payload: bestPayload, text: bestText, truncated: true };
}

/** Paginate and bound a list response under `CHARACTER_LIMIT` by reducing item count. */
export function paginateAndBoundList<T>(
  pageItems: T[],
  hasMoreSource: boolean,
  offset: number,
  format: ResponseFormat,
  renderMarkdown: (
    items: T[],
    hasMore: boolean,
    nextOffset: number | undefined,
  ) => string,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safePageItems = redactDeep(pageItems, knownSecrets);
  let current = safePageItems;

  const renderFor = (items: T[]) => {
    const nextOffsetCandidate = offset + items.length;
    const hasMore = hasMoreSource || items.length < safePageItems.length;
    const nextOffset = hasMore ? nextOffsetCandidate : undefined;
    const payload: Record<string, unknown> = {
      count: items.length,
      offset,
      has_more: hasMore,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
      items,
    };
    const text =
      format === "json"
        ? JSON.stringify(payload, null, 2)
        : renderMarkdown(items, hasMore, nextOffset);
    return { payload, text };
  };

  let rendered = renderFor(current);
  while (current.length > 1 && rendered.text.length > CHARACTER_LIMIT) {
    current = current.slice(0, Math.ceil(current.length / 2));
    rendered = renderFor(current);
  }

  if (format === "json") {
    const boundedPayload =
      rendered.text.length > CHARACTER_LIMIT
        ? boundJsonPayloadToLimit(rendered.payload, CHARACTER_LIMIT)
        : rendered.payload;
    const boundedText =
      boundedPayload === rendered.payload
        ? rendered.text
        : JSON.stringify(boundedPayload, null, 2);
    return {
      content: [{ type: "text", text: boundedText }],
      structuredContent: boundedPayload,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: truncateString(rendered.text, CHARACTER_LIMIT).text,
      },
    ],
  };
}

function formatTs(ts: number | null | undefined): string {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) {
    return "n/a";
  }
  return new Date(ts).toISOString();
}

function formatUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) {
    return "n/a";
  }
  return `$${usd.toFixed(6)}`;
}

type LogEntryLike = { seq: number; stream: string; text: string };

function trimLogsToBudget<
  TLog extends LogEntryLike,
  TContainer extends { logs: TLog[]; nextAfterSeq: number },
>(detail: TContainer, format: ResponseFormat): Record<string, unknown> {
  const serialize = (
    logs: TLog[],
    nextAfterSeq: number,
    truncated: boolean,
  ) => {
    const payload: Record<string, unknown> = {
      ...detail,
      logs,
      nextAfterSeq,
      ...(truncated ? { logsTruncated: true } : {}),
    };
    return {
      payload,
      len: format === "json" ? JSON.stringify(payload, null, 2).length : 0,
    };
  };

  let logs = detail.logs;
  let attempt = serialize(logs, detail.nextAfterSeq, false);

  if (format === "json" && attempt.len > CHARACTER_LIMIT) {
    while (logs.length > 1 && attempt.len > CHARACTER_LIMIT) {
      logs = logs.slice(0, Math.floor(logs.length / 2));
      const nextCursor = logs[logs.length - 1].seq;
      attempt = serialize(logs, nextCursor, true);
    }
    if (logs.length === 1 && attempt.len > CHARACTER_LIMIT) {
      const single = logs[0];
      const singleEntryNote =
        "A single log entry exceeded CHARACTER_LIMIT and was truncated in place; redirect full output to a /tmp/... file and inspect slices.";
      const fitted = fitStringToJsonBudget(
        (text) => ({
          ...detail,
          logs: [{ ...single, text }],
          nextAfterSeq: single.seq,
          logsTruncated: true,
          logEntryTruncated: true,
          truncationNote: singleEntryNote,
        }),
        single.text,
      );
      if (JSON.stringify(fitted.payload, null, 2).length <= CHARACTER_LIMIT) {
        return fitted.payload;
      }
      const fallbackCursor =
        detail.logs.length > 0
          ? Math.max(0, detail.logs[0].seq - 1)
          : detail.nextAfterSeq;
      return serialize([], fallbackCursor, true).payload;
    }
  }

  return attempt.payload;
}

function formatLogsBlock(
  logs: ReadonlyArray<RunLogEntry | SessionLogEntry>,
  nextAfterSeq: number,
  logsTruncated?: boolean,
  truncationNote?: string,
): string[] {
  if (logs.length === 0) {
    return ["- Logs: none"];
  }
  const combined = logs
    .map((entry) => `[#${entry.seq} ${entry.stream}] ${entry.text.trimEnd()}`)
    .join("\n");
  const capped = truncateString(combined, 12_000);
  const lines = ["", "### Logs", "```text", capped.text, "```"];
  if (truncationNote) {
    lines.push(truncationNote);
  } else if (logsTruncated || capped.truncated) {
    lines.push(`More logs may exist; poll with after_seq=${nextAfterSeq}.`);
  }
  return lines;
}

function formatProviderSizesCell(provider: ProviderInfo): string {
  const sizes = provider.sizeTable?.sizes;
  if (!sizes) {
    return "none";
  }
  const entries: string[] = [];
  for (const size of SANDBOX_SIZES) {
    const entry = sizes[size];
    if (!entry) continue;
    entries.push(
      `${size}: ${entry.vcpu}/${entry.memoryGb} @ $${entry.hourlyUsd.toFixed(4)}/hr`,
    );
  }
  return entries.length > 0 ? entries.join(", ") : "none";
}

/** Format Provider catalog and health statuses as Markdown. */
export function formatProvidersMarkdown(providers: ProviderInfo[]): string {
  if (providers.length === 0) {
    return "No Providers returned.";
  }
  const lines = [
    `# Kubik Providers (${providers.length})`,
    "",
    ...(providers.some((p) => p.kind === "local") ? [DOCKER_NOTICE, ""] : []),
    "| Provider | Status | Default (Rate/hr) | Sandbox Sizes (vCPU/GB @ $/hr) | Image | Billing | Median Boot | Median Exec | Active Sandbox Leases | Cooldown | Capabilities |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const p of providers) {
    const cooldown = p.inCooldown
      ? `Yes (until ${formatTs(p.cooldownUntil)})`
      : "No";
    const capabilities =
      p.capabilities.length > 0 ? p.capabilities.join(", ") : "none";
    const defEntry = p.sizeTable?.default;
    const defVcpu = defEntry?.vcpu ?? p.defaultVcpu;
    const defMem = defEntry?.memoryGb ?? p.defaultMemoryGb;
    const defRate = defEntry?.hourlyUsd ?? p.hourlyUsd;
    const defaultSummary =
      defVcpu !== undefined && defMem !== undefined
        ? `${defVcpu}/${defMem} @ $${defRate.toFixed(4)}/hr`
        : `$${defRate.toFixed(4)}/hr`;
    lines.push(
      `| ${p.name} (\`${p.providerId}\`) | ${p.status} | ${defaultSummary} | ${formatProviderSizesCell(p)} | ${p.imageKind ?? "n/a"} | ${p.billingModel} | ${p.medianBootMs}ms | ${p.medianExecMs}ms | ${p.activeLeases} | ${cooldown} | ${capabilities} |`,
    );
  }
  return lines.join("\n");
}

/** Format a Route Preview forecast as Markdown. */
export function formatRoutePreviewMarkdown(preview: RoutePreview): string {
  const lines = [
    "# Route Preview",
    `- Selected Provider: ${preview.providerName ? `${preview.providerName} (\`${preview.providerId}\`)` : "None"}`,
    `- Routing Policy: \`${preview.strategy}\``,
    ...(preview.size ? [`- Sandbox Size: \`${preview.size}\``] : []),
    ...(preview.resources
      ? [
          `- Resources: ${preview.resources.vcpu} vCPU / ${preview.resources.memoryGb} GB`,
        ]
      : []),
    `- Estimated cost: ${formatUsd(preview.estimatedCostUsd)}`,
    `- Expected boot: ${preview.expectedBootMs}ms`,
    `- Expected total: ${preview.expectedTotalMs}ms`,
    ...(preview.quickFallbackMs !== null
      ? [`- Quick fallback deadline: ${preview.quickFallbackMs}ms`]
      : []),
    `- Reason: ${preview.reason}`,
  ];
  if (preview.candidates.length > 0) {
    lines.push(
      "",
      "## Candidate order",
      ...preview.candidates.map(
        (c, idx) =>
          `${idx + 1}. ${c.providerName} (\`${c.providerId}\`): est ${formatUsd(c.estimatedCostUsd)}, boot ${c.expectedBootMs}ms, total ${c.expectedTotalMs}ms`,
      ),
    );
  }
  return lines.join("\n");
}

/** Format a Plan (`kubik_plan`) as Markdown, including the per-Provider walk. */
export function formatPlanMarkdown(plan: Plan): string {
  const lines = [
    "# Plan",
    `- Result: ${plan.ok ? "placeable" : "not placeable"} (\`${plan.reason}\`)`,
    `- Kind: \`${plan.kind}\``,
    `- Routing Policy: \`${plan.strategy}\``,
    `- Message: ${plan.message}`,
    ...(plan.placement
      ? [
          `- Placement: ${plan.placement.providerName} (\`${plan.placement.providerId}\`)`,
          `- Estimated cost: ${formatUsd(plan.estimatedCostUsd)}`,
        ]
      : []),
    ...(plan.quickFallbackMs !== null
      ? [`- Quick fallback deadline: ${plan.quickFallbackMs}ms`]
      : []),
  ];
  if (plan.fallbacks.length > 0) {
    lines.push(
      "",
      "## Fallbacks",
      ...plan.fallbacks.map(
        (c, idx) =>
          `${idx + 1}. ${c.providerName} (\`${c.providerId}\`): est ${formatUsd(c.estimatedCostUsd)}, boot ${c.expectedBootMs}ms`,
      ),
    );
  }
  if (plan.walk.length > 0) {
    lines.push(
      "",
      "## Provider walk",
      ...plan.walk.map(
        (entry) =>
          `- \`${entry.providerId}\`: ${entry.verdict === "eligible" ? "eligible" : `skipped (${entry.reason ?? "unknown"})${entry.reason === "sessions_unsupported" ? ": Provider does not support Sessions" : ""}`}`,
      ),
    );
  }
  return lines.join("\n");
}

/** Format async Run submission confirmation as Markdown. */
export function formatRunSubmittedMarkdown(submitted: RunSubmitted): string {
  return [
    "# Run submitted",
    `- Run ID: \`${submitted.runId}\``,
    `- Status: \`${submitted.status}\``,
    `- Deduplicated: ${submitted.deduplicated}`,
    "",
    `Call \`kubik_get_run\` with \`run_id="${submitted.runId}"\` to inspect output and status.`,
  ].join("\n");
}

/** Format a full Run detail (and enforce JSON character cap on logs). */
export function formatRunDetailResult(
  detail: RunDetail,
  format: ResponseFormat,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safeDetail = redactDeep(detail, knownSecrets);
  const payload = trimLogsToBudget(safeDetail, format);
  return buildToolResponse(format, payload, (data) => {
    const r = data.run as RunDetail["run"];
    const attempts = data.attempts as RunDetail["attempts"];
    const logs = data.logs as RunDetail["logs"];
    const nextAfterSeq = data.nextAfterSeq as number;
    const logsTruncated = Boolean(data.logsTruncated);
    const truncationNote =
      typeof data.truncationNote === "string" ? data.truncationNote : undefined;
    const lines = [
      `# Run \`${r._id}\``,
      `- Status: \`${r.status}\``,
      `- Provider: ${r.selectedProvider ? `\`${r.selectedProvider}\`` : "none"} (policy: \`${r.policyUsed}\`)`,
      `- Runtime: \`${r.runtime}\``,
      ...(r.size ? [`- Sandbox Size: \`${r.size}\``] : []),
      ...(r.resources
        ? [`- Resources: ${r.resources.vcpu} vCPU / ${r.resources.memoryGb} GB`]
        : []),
      `- Boot / Exec: ${r.bootMs}ms / ${r.execMs}ms`,
      `- Cost: ${formatUsd(r.costUsd)}`,
      `- Exit code: ${r.exitCode ?? "n/a"}`,
      ...(r.failureClass ? [`- Failure class: \`${r.failureClass}\``] : []),
      ...(r.errorMessage ? [`- Error: ${r.errorMessage}`] : []),
      `- Next log cursor (\`after_seq\`): ${nextAfterSeq}`,
      ...(attempts.length > 0
        ? [
            "",
            "## Attempts",
            ...attempts.map(
              (a) =>
                `- #${a.attemptNumber} \`${a.providerId}\`: \`${a.status}\` (boot ${a.bootMs}ms, exec ${a.execMs}ms, ${formatUsd(a.costUsd)}${a.errorMessage ? `, error: ${a.errorMessage}` : ""})`,
            ),
          ]
        : []),
      ...formatLogsBlock(logs, nextAfterSeq, logsTruncated, truncationNote),
    ];
    return lines.join("\n");
  });
}

/** Format Run kill result as Markdown. */
export function formatKillRunMarkdown(res: KillRunResult): string {
  return [
    `# Run \`${res.runId}\` kill`,
    `- Status: \`${res.status}\``,
    `- Already terminal: ${res.alreadyTerminal}`,
  ].join("\n");
}

/** Format async Race creation confirmation as Markdown. */
export function formatRaceCreatedMarkdown(created: RaceCreated): string {
  return [
    "# Race launched",
    `- Race ID: \`${created.raceId}\``,
    `- Lane Run IDs: ${created.runIds.map((id) => `\`${id}\``).join(", ")}`,
    `- Deduplicated: ${created.deduplicated}`,
    "",
    `Call \`kubik_get_race\` with \`race_id="${created.raceId}"\` to inspect lane winners and outputs.`,
  ].join("\n");
}

/** Format a Race detail payload cleanly within `CHARACTER_LIMIT`. */
export function formatRaceDetailResult(
  detail: RaceDetail,
  format: ResponseFormat,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safeDetail = redactDeep(detail, knownSecrets);
  let trimLogs = false;
  const buildBoundedPayload = (
    compactLogs: boolean,
  ): Record<string, unknown> => ({
    ...safeDetail,
    lanes: safeDetail.lanes.map((lane) => ({
      ...lane,
      logs: compactLogs ? lane.logs.slice(-5) : lane.logs,
    })),
    ...(compactLogs ? { logsTruncated: true } : {}),
  });

  let payload = buildBoundedPayload(false);
  if (
    format === "json" &&
    JSON.stringify(payload, null, 2).length > CHARACTER_LIMIT
  ) {
    trimLogs = true;
    payload = buildBoundedPayload(true);
    if (JSON.stringify(payload, null, 2).length > CHARACTER_LIMIT) {
      payload = {
        ...safeDetail,
        lanes: safeDetail.lanes.map((lane) => ({
          ...lane,
          logs: [],
        })),
        logsTruncated: true,
      };
    }
  }

  return buildToolResponse(format, payload, (data) => {
    const typed = data as unknown as RaceDetail & { logsTruncated?: boolean };
    const lines = [
      `# Race \`${typed.race._id}\``,
      `- Status: \`${typed.status}\` (${typed.completedCount}/${typed.totalCount} lanes finished)`,
      ...(typed.race.size ? [`- Sandbox Size: \`${typed.race.size}\``] : []),
      `- Fastest Provider: ${typed.fastestProviderId ? `\`${typed.fastestProviderId}\` (Run \`${typed.fastestRunId}\`)` : "n/a"}`,
      `- Cheapest Provider: ${typed.cheapestProviderId ? `\`${typed.cheapestProviderId}\` (Run \`${typed.cheapestRunId}\`)` : "n/a"}`,
      "",
      "| Provider | Run ID | Status | Boot | Exec | Cost | Exit |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...typed.lanes.map((lane) => {
        const r = lane.run;
        return `| \`${r.selectedProvider ?? r.pinnedProvider ?? "unknown"}\` | \`${r._id}\` | \`${r.status}\` | ${r.bootMs}ms | ${r.execMs}ms | ${formatUsd(r.costUsd)} | ${r.exitCode ?? "n/a"} |`;
      }),
    ];
    for (const lane of typed.lanes) {
      const provider =
        lane.run.selectedProvider ?? lane.run.pinnedProvider ?? "unknown";
      const output = lane.logs
        .map((l) => `[${l.stream}] ${l.text.trimEnd()}`)
        .join("\n");
      if (output) {
        const capped = truncateString(
          output,
          Math.floor(8_000 / Math.max(1, typed.lanes.length)),
        );
        lines.push(
          "",
          `## Lane \`${provider}\` (\`${lane.run._id}\`)`,
          "```text",
          capped.text,
          "```",
        );
      }
    }
    if (trimLogs || typed.logsTruncated) {
      lines.push(
        "",
        "Lane logs were truncated; inspect an individual lane with `kubik_get_run`.",
      );
    }
    return lines.join("\n");
  });
}

/**
 * Render an inline names-only suffix for a Session Command table row or list
 * entry, so per-command `env` / `secrets` stay visible without their values.
 */
function formatSessionEnvNamesSuffix(
  names: SessionEnvNames | undefined,
): string {
  const envNames = names?.envNames ?? [];
  const secretNames = names?.secretNames ?? [];
  if (envNames.length === 0 && secretNames.length === 0) {
    return "";
  }
  const parts = [
    ...(envNames.length > 0 ? [`env=${envNames.join(",")}`] : []),
    ...(secretNames.length > 0 ? [`secrets=${secretNames.join(",")}`] : []),
  ];
  return ` [${parts.join(" ")}]`;
}

/** Format a paginated list of Sessions as Markdown. */
export function formatSessionListMarkdown(
  sessions: SessionInfo[],
  offset: number,
  hasMore: boolean,
  nextOffset: number | undefined,
): string {
  if (sessions.length === 0) {
    return offset === 0
      ? "No active or recent Sessions found."
      : `No Sessions found at offset=${offset}.`;
  }
  const lines = [
    `# Kubik Sessions (showing ${sessions.length}, offset=${offset})`,
    "",
    "| Session ID | Status | Provider | Image | BYOK | Boot | Cost | TTL Deadline |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...sessions.map(
      (s) =>
        `| \`${s._id}\` | \`${s.status}\` | ${s.selectedProvider ? `\`${s.selectedProvider}\`` : "pending"} | ${s.image ? `\`${s.image}\`` : "default"} | ${s.isByok ? "yes" : "no"} | ${s.bootMs}ms | ${formatUsd(s.settledCostUsd ?? s.costUsd)} | ${formatTs(s.ttlDeadlineAt)} |`,
    ),
  ];
  if (hasMore && nextOffset !== undefined) {
    lines.push(
      "",
      `More results available: call again with \`offset=${nextOffset}\`.`,
    );
  }
  return lines.join("\n");
}

/** Format a full SessionDetail (bounded under CHARACTER_LIMIT in JSON mode). */
export function formatSessionDetailResult(
  detail: SessionDetail,
  format: ResponseFormat,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safeDetail = redactDeep(detail, knownSecrets);
  const payload = trimLogsToBudget(safeDetail, format);
  return buildToolResponse(format, payload, (data) => {
    const s = data.session as SessionDetail["session"];
    const cmds = data.commands as SessionDetail["commands"];
    const logs = data.logs as SessionDetail["logs"];
    const leases = data.leases as SessionDetail["leases"];
    const nextAfterSeq = data.nextAfterSeq as number;
    const logsTruncated = Boolean(data.logsTruncated);
    const truncationNote =
      typeof data.truncationNote === "string" ? data.truncationNote : undefined;
    const lines = [
      `# Session \`${s._id}\``,
      `- Status: \`${s.status}\``,
      `- Provider: ${s.selectedProvider ? `\`${s.selectedProvider}\`` : "pending"} (policy: \`${s.policyUsed}\`, BYOK: ${s.isByok})`,
      ...(s.size ? [`- Sandbox Size: \`${s.size}\``] : []),
      ...(s.image ? [`- Custom Image: \`${s.image}\``] : []),
      ...(s.resources
        ? [`- Resources: ${s.resources.vcpu} vCPU / ${s.resources.memoryGb} GB`]
        : []),
      `- Sandbox ref: ${s.sandboxRef ? `\`${s.sandboxRef}\`` : "n/a"}`,
      `- TTL: ${s.ttlSeconds}s (expires ${formatTs(s.ttlDeadlineAt)})`,
      `- Cost: ${formatUsd(s.settledCostUsd ?? s.costUsd)} (settled: ${s.costSettled})`,
      ...formatSessionEnvNamesLines(s),
      ...(s.errorMessage ? [`- Error: ${s.errorMessage}`] : []),
      `- Next log cursor (\`after_seq\`): ${nextAfterSeq}`,
      ...(leases.length > 0
        ? [
            `- Sandbox Leases: ${leases.map((l) => `\`${l.sandboxRef}\` (${l.status})`).join(", ")}`,
          ]
        : []),
      ...(cmds.length > 0
        ? [
            "",
            "## Session Commands",
            ...cmds.map(
              (c) =>
                `- #${c.commandNumber} \`${c._id}\` (${c.mode}, \`${c.status}\`, exit=${c.exitCode ?? "n/a"}): \`${c.command}\`${formatSessionEnvNamesSuffix(c)}`,
            ),
          ]
        : []),
      ...formatLogsBlock(logs, nextAfterSeq, logsTruncated, truncationNote),
    ];
    return lines.join("\n");
  });
}

/** Format Session TTL renewal result as Markdown. */
export function formatSessionRenewMarkdown(res: SessionRenewResult): string {
  return [
    `# Session \`${res.sessionId}\` TTL renewed`,
    `- TTL seconds: ${res.ttlSeconds}s`,
    `- New TTL deadline: ${formatTs(res.ttlDeadlineAt)}`,
    `- Provider TTL extended: ${res.providerRenewed}`,
    ...(res.note ? [`- Note: ${res.note}`] : []),
  ].join("\n");
}

/** Return the preview URL intact only in the dedicated preview tool response. */
export function formatSessionPreviewResult(
  { url, access, port, expiresAt }: PreviewUrl,
  format: ResponseFormat,
): FormattedToolResult {
  const payload = { url, access, port, expiresAt };
  const text =
    format === "json"
      ? JSON.stringify(payload, null, 2)
      : [
          "## Session preview URL",
          `- Access: ${access}`,
          `- Port: ${port}`,
          `- URL: ${url}`,
          `- Expires: ${expiresAt === null ? "Session lifetime (no preview expiry)" : new Date(expiresAt).toISOString()}`,
        ].join("\n");
  if (text.length > CHARACTER_LIMIT) {
    throw new Error("Session preview URL exceeds the tool response limit.");
  }
  return {
    content: [{ type: "text", text }],
    ...(format === "json" ? { structuredContent: payload } : {}),
  };
}

/** Format Session close or kill result as Markdown. */
export function formatSessionCloseMarkdown(res: SessionCloseResult): string {
  return [
    `# Session \`${res.sessionId}\` ${res.status}`,
    `- Status: \`${res.status}\``,
    `- Already terminal: ${res.alreadyTerminal}`,
    `- Cost: ${formatUsd(res.settledCostUsd ?? res.costUsd)} (settled: ${res.costSettled})`,
  ].join("\n");
}

/** Format foreground Session `exec` result (bounded under CHARACTER_LIMIT). */
export function formatSessionExecResult(
  sessionId: string,
  result: SessionExecResult,
  format: ResponseFormat,
  knownSecrets?: readonly string[],
  names?: SessionEnvNames,
): FormattedToolResult {
  const safeResult = redactDeep(result, knownSecrets);
  const envNames = names?.envNames ?? [];
  const secretNames = names?.secretNames ?? [];
  const namesPayload = {
    ...(envNames.length > 0 ? { envNames } : {}),
    ...(secretNames.length > 0 ? { secretNames } : {}),
  };
  const halfBudget = Math.floor((CHARACTER_LIMIT - 2_000) / 2);
  let stdoutText: string;
  let stderrText: string;
  let truncated: boolean;
  let payload: Record<string, unknown>;

  if (format === "json") {
    const initial: Record<string, unknown> = {
      sessionId,
      ...safeResult,
      ...namesPayload,
    };
    if (JSON.stringify(initial, null, 2).length <= CHARACTER_LIMIT) {
      stdoutText = safeResult.stdout;
      stderrText = safeResult.stderr;
      truncated = false;
      payload = initial;
    } else {
      const stderrFit = fitStringToJsonBudget(
        (text, trunc) => ({
          sessionId,
          ...safeResult,
          ...namesPayload,
          stdout: "",
          stderr: text,
          ...(trunc ? { outputTruncated: true } : {}),
        }),
        safeResult.stderr,
        "utf8",
        Math.max(2_000, Math.floor(CHARACTER_LIMIT / 2)),
      );
      const stdoutFit = fitStringToJsonBudget(
        (text, trunc) => ({
          sessionId,
          ...safeResult,
          ...namesPayload,
          stdout: text,
          stderr: stderrFit.text,
          ...(trunc || stderrFit.truncated ? { outputTruncated: true } : {}),
        }),
        safeResult.stdout,
        "utf8",
        CHARACTER_LIMIT,
      );
      stdoutText = stdoutFit.text;
      stderrText = stderrFit.text;
      truncated = stdoutFit.truncated || stderrFit.truncated;
      payload = stdoutFit.payload;
    }
  } else {
    const stdoutCap = truncateString(safeResult.stdout, halfBudget);
    const stderrCap = truncateString(safeResult.stderr, halfBudget);
    stdoutText = stdoutCap.text;
    stderrText = stderrCap.text;
    truncated = stdoutCap.truncated || stderrCap.truncated;
    payload = {
      sessionId,
      ...safeResult,
      ...namesPayload,
      stdout: stdoutText,
      stderr: stderrText,
      ...(truncated ? { outputTruncated: true } : {}),
    };
  }

  return buildToolResponse(format, payload, () => {
    const lines = [
      `# Session \`${sessionId}\` command #${safeResult.commandNumber} (\`${safeResult.commandId}\`)`,
      `- Status: \`${safeResult.status}\``,
      `- Exit code: ${safeResult.exitCode ?? "n/a"}`,
      `- Duration: ${safeResult.durationMs}ms`,
      ...formatSessionEnvNamesLines(names),
      ...(safeResult.failureClass
        ? [`- Failure class: \`${safeResult.failureClass}\``]
        : []),
      ...(safeResult.errorMessage
        ? [`- Error: ${safeResult.errorMessage}`]
        : []),
    ];
    if (stdoutText) {
      lines.push("", "## stdout", "```text", stdoutText.trimEnd(), "```");
    }
    if (stderrText) {
      lines.push("", "## stderr", "```text", stderrText.trimEnd(), "```");
    }
    if (truncated) {
      lines.push(
        "",
        "Output truncated to stay within MCP response limits; inspect full output by redirecting to a `/tmp/...` file in the Session and reading slices.",
      );
    }
    return lines.join("\n");
  });
}

/** Format detached Session Command launch confirmation as Markdown. */
export function formatSessionCommandStartedMarkdown(
  sessionId: string,
  started: SessionCommandStarted,
  names?: SessionEnvNames,
): string {
  return [
    "# Detached Session Command started",
    `- Session ID: \`${sessionId}\``,
    `- Command ID: \`${started.commandId}\``,
    `- Command #: ${started.commandNumber}`,
    `- Status: \`${started.status}\``,
    `- Deduplicated: ${started.deduplicated}`,
    ...formatSessionEnvNamesLines(names),
    "",
    `Call \`kubik_get_session_command\` with \`session_id="${sessionId}"\` and \`command_id="${started.commandId}"\` (pass \`wait=true\` to wait for completion).`,
  ].join("\n");
}

/** Format a detached Session Command detail payload cleanly within `CHARACTER_LIMIT`. */
export function formatSessionCommandDetailResult(
  detail: SessionCommandDetail,
  format: ResponseFormat,
  knownSecrets?: readonly string[],
): FormattedToolResult {
  const safeDetail = redactDeep(detail, knownSecrets);
  const payload = trimLogsToBudget(safeDetail, format);
  return buildToolResponse(format, payload, (data) => {
    const c = data.command as SessionCommandDetail["command"];
    const logs = data.logs as SessionCommandDetail["logs"];
    const nextAfterSeq = data.nextAfterSeq as number;
    const logsTruncated = Boolean(data.logsTruncated);
    const truncationNote =
      typeof data.truncationNote === "string" ? data.truncationNote : undefined;
    const lines = [
      `# Session Command \`${c._id}\` (#${c.commandNumber})`,
      `- Session ID: \`${c.sessionId}\``,
      `- Status: \`${c.status}\` (${c.mode}, runtime \`${c.runtime}\`)`,
      `- Command: \`${c.command}\``,
      ...(c.cwd ? [`- CWD: \`${c.cwd}\``] : []),
      ...formatSessionEnvNamesLines(c),
      `- Exit code: ${c.exitCode ?? "n/a"}`,
      ...(c.failureClass ? [`- Failure class: \`${c.failureClass}\``] : []),
      ...(c.errorMessage ? [`- Error: ${c.errorMessage}`] : []),
      `- Next log cursor (\`after_seq\`): ${nextAfterSeq}`,
      ...formatLogsBlock(logs, nextAfterSeq, logsTruncated, truncationNote),
    ];
    return lines.join("\n");
  });
}

/** Format Session Command kill result as Markdown. */
export function formatSessionCommandKillMarkdown(
  sessionId: string,
  res: SessionCommandKillResult,
): string {
  return [
    `# Session Command \`${res.commandId}\` kill`,
    `- Session ID: \`${sessionId}\``,
    `- Status: \`${res.status}\``,
    `- Already terminal: ${res.alreadyTerminal}`,
  ].join("\n");
}

/** Format Session file write confirmation as Markdown. */
export function formatFileWriteMarkdown(
  sessionId: string,
  res: SessionUploadResult,
): string {
  return [
    "# Session file written",
    `- Session ID: \`${sessionId}\``,
    `- Path: \`${res.path}\``,
    `- Bytes written: ${res.byteLength}`,
  ].join("\n");
}

/** Format Session file read payload cleanly within `CHARACTER_LIMIT`. */
export function formatFileReadResult(params: {
  sessionId: string;
  path: string;
  encoding: "utf8" | "base64";
  byteLength: number;
  encodedContent: string;
  format: ResponseFormat;
  knownSecrets?: readonly string[];
}): FormattedToolResult {
  const safeEncodedContent =
    params.encoding === "utf8"
      ? redactSensitiveText(params.encodedContent, params.knownSecrets)
      : params.encodedContent;

  const buildFilePayload = (text: string, isTruncated: boolean) => ({
    sessionId: params.sessionId,
    path: params.path,
    encoding: params.encoding,
    byteLength: params.byteLength,
    content: text,
    truncated: isTruncated,
    ...(isTruncated
      ? {
          hint: "File exceeds MCP response character limit; use kubik_exec_session with sed, head, or tail to inspect slices.",
        }
      : {}),
  });

  type FileReadPayload = ReturnType<typeof buildFilePayload>;
  let content: string;
  let truncated: boolean;
  let payload: FileReadPayload;

  if (params.format === "json") {
    const fitted = fitStringToJsonBudget(
      buildFilePayload,
      safeEncodedContent,
      params.encoding,
      CHARACTER_LIMIT,
    );
    content = fitted.text;
    truncated = fitted.truncated;
    payload = fitted.payload;
  } else {
    const maxContentChars = CHARACTER_LIMIT - 2_000;
    content = safeEncodedContent;
    truncated = false;
    if (content.length > maxContentChars) {
      truncated = true;
      if (params.encoding === "base64") {
        const alignedLimit = Math.floor(maxContentChars / 4) * 4;
        content = safeEncodedContent.slice(0, alignedLimit);
      } else {
        content = truncateString(safeEncodedContent, maxContentChars).text;
      }
    }
    payload = buildFilePayload(content, truncated);
  }

  return buildToolResponse(
    params.format,
    payload,
    (safePayload) => {
      const lines = [
        `# Session file \`${safePayload.path}\``,
        `- Session ID: \`${safePayload.sessionId}\``,
        `- Encoding: \`${params.encoding}\``,
        `- Total bytes: ${params.byteLength}`,
        ...(truncated
          ? [
              `- Truncated: true (returned ${safePayload.content.length} ${params.encoding} chars; use \`kubik_exec_session\` with \`sed\` / \`head\` / \`tail\` to read specific byte/line ranges)`,
            ]
          : []),
        "",
        "```text",
        safePayload.content,
        "```",
      ];
      return lines.join("\n");
    },
    params.knownSecrets,
  );
}

/** Serialize an MCP Resource JSON payload with secret scrubbing and `CHARACTER_LIMIT` enforcement. */
export function serializeBoundedResourceJson(
  value: object,
  knownSecrets?: readonly string[],
): string {
  const safeValue = redactDeep(value, knownSecrets);
  const maybeLogContainer = safeValue as {
    logs?: LogEntryLike[];
    nextAfterSeq?: number;
  };
  const logTrimmed =
    Array.isArray(maybeLogContainer.logs) &&
    typeof maybeLogContainer.nextAfterSeq === "number"
      ? trimLogsToBudget(
          safeValue as { logs: LogEntryLike[]; nextAfterSeq: number },
          "json",
        )
      : safeValue;
  const bounded = boundJsonPayloadToLimit(logTrimmed, CHARACTER_LIMIT);
  return JSON.stringify(bounded, null, 2);
}
