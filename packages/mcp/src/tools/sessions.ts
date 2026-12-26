import type { McpServer } from "@modelcontextprotocol/server";
import {
  createAbortError,
  KubikError,
  type KubikClient,
  type SessionByokCredentials,
  type SessionDetail,
  type SessionHandle,
} from "@kubik-dev/sdk/remote";
import {
  type EnvRecord,
  parseSessionEnvPayload,
} from "@kubik-dev/sdk/providers/sessionEnv";
import * as z from "zod/v4";
import { DOCKER_NOTICE, MAX_INLINE_FILE_WRITE_BYTES } from "../constants.js";
import { redactSensitiveText } from "../redact.js";
import {
  buildToolResponse,
  executeTool,
  formatFileReadResult,
  formatFileWriteMarkdown,
  formatSessionCloseMarkdown,
  formatSessionCommandDetailResult,
  formatSessionCommandKillMarkdown,
  formatSessionCommandStartedMarkdown,
  formatSessionDetailResult,
  formatSessionExecResult,
  formatSessionListMarkdown,
  formatSessionPreviewResult,
  formatSessionRenewMarkdown,
  paginateAndBoundList,
  type SessionEnvNames,
} from "../formatting.js";
import { createProgressReporter } from "../progress.js";
import {
  IdempotencyKeySchema,
  PreviewAccessRequestSchema,
  ProviderIdSchema,
  ResponseFormatSchema,
  RoutingPolicySchema,
  RuntimeSchema,
  SandboxPathSchema,
  RequireSchema,
  SandboxSizeSchema,
  SessionEnvSchema,
  SessionSecretsSchema,
  VisibilitySchema,
} from "../schemas.js";

/** Dependencies required to register Session, Session Command, and file tools. */
export interface SessionToolDeps {
  client: KubikClient;
  remoteByok?: SessionByokCredentials;
  knownSecrets?: readonly string[];
}

/**
 * Extends the server-wide redaction list with the secret values a caller passed
 * to this tool call, so no secret can echo back through output, progress
 * updates, or error text.
 */
function withSessionSecrets(
  knownSecrets: readonly string[] | undefined,
  secrets: EnvRecord | undefined,
): readonly string[] | undefined {
  if (secrets === undefined) {
    return knownSecrets;
  }
  const values = Object.values(secrets);
  if (values.length === 0) {
    return knownSecrets;
  }
  return [...(knownSecrets ?? []), ...values];
}

/**
 * Validates `env` and `secrets` before any SDK call. Mirrors the Remote,
 * Standalone, and HTTP rules: name syntax, reserved names, overlap, and the
 * variable count and byte limits. Messages name variables only, never values.
 */
function resolveSessionEnvPayload(
  env: EnvRecord | undefined,
  secrets: EnvRecord | undefined,
): { env?: EnvRecord; secrets?: EnvRecord; names: SessionEnvNames } {
  const parsed = parseSessionEnvPayload(env, secrets);
  if (!parsed.ok) {
    throw new KubikError(400, "bad_request", parsed.message, false);
  }
  return {
    ...(parsed.value.env ? { env: parsed.value.env } : {}),
    ...(parsed.value.secrets ? { secrets: parsed.value.secrets } : {}),
    names: {
      ...(parsed.value.envNames.length > 0
        ? { envNames: parsed.value.envNames }
        : {}),
      ...(parsed.value.secretNames.length > 0
        ? { secretNames: parsed.value.secretNames }
        : {}),
    },
  };
}

function decodeInlinePayload(
  content: string,
  encoding: "utf8" | "base64",
): Uint8Array {
  if (encoding === "utf8") {
    return new TextEncoder().encode(content);
  }
  const compact = content.replace(/\s+/g, "");
  if (
    compact.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
      compact,
    )
  ) {
    throw new Error(
      "Invalid base64 payload: ensure content uses standard base64 padding without illegal characters.",
    );
  }
  return new Uint8Array(Buffer.from(compact, "base64"));
}

async function attachSession(
  deps: SessionToolDeps,
  sessionId: string,
  signal: AbortSignal,
): Promise<SessionHandle> {
  return await deps.client.sessions.attach(sessionId, {
    ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
    signal,
  });
}

/**
 * Register all 12 Session lifecycle, preview, foreground `exec`, detached `Session Command`,
 * and inline file tools on an McpServer instance.
 */
export function registerSessionTools(
  server: McpServer,
  deps: SessionToolDeps,
): void {
  server.registerTool(
    "kubik_create_session",
    {
      title: "Create Stateful Kubik Session",
      description: `Provision a long-lived stateful sandbox Session backed by a single Sandbox Lease across multiple commands and file operations until closed, killed, or TTL-reaped. ${DOCKER_NOTICE}

Write workspace files under /tmp/... (e.g. /tmp/app) so workflows remain portable across Providers such as InstaBox. Close the Session with kubik_close_session when finished.

Pass env for non-secret variables and secrets for credentials. Secret values are never persisted, are redacted from logs and tool output, and only their names come back on the Session.`,
      inputSchema: z.strictObject({
        provider: ProviderIdSchema.optional().describe(
          "Optional pinned Provider instead of Routing Policy selection",
        ),
        policy: RoutingPolicySchema.optional().describe(
          "Optional Routing Policy override when provider is omitted",
        ),
        size: SandboxSizeSchema.optional().describe(
          "Optional minimum Sandbox Size ('small' 1 vCPU / 2 GB, 'medium' 2 / 4, 'large' 4 / 8, 'xlarge' 8 / 16; omit for Provider default)",
        ),
        image: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe(
            "Optional Custom Image: a pinned public OCI reference with an explicit non-'latest' tag or an '@sha256:<digest>' (for example 'node:22.11.0-bookworm'). Only 'oci' Providers (see kubik_list_providers) can boot it. Remote mode requires a sessions-scoped API key or BYOK credentials. The image must include bash, setsid, tar, base64, stat and dd. Boot can take up to 5 minutes.",
          ),
        require: RequireSchema.optional(),
        ttl_seconds: z
          .number()
          .int()
          .min(60)
          .max(86_400)
          .optional()
          .describe(
            "Session TTL in seconds (default 3600; default maximum 14400 via SESSION_MAX_TTL_SECONDS, hard ceiling 86400)",
          ),
        visibility: VisibilitySchema.optional().describe(
          "Optional Session visibility ('private' default or 'public')",
        ),
        env: SessionEnvSchema,
        secrets: SessionSecretsSchema,
        idempotency_key: IdempotencyKeySchema,
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx) => {
      const toolSecrets = withSessionSecrets(deps.knownSecrets, args.secrets);
      return await executeTool(toolSecrets, async () => {
        const envPayload = resolveSessionEnvPayload(args.env, args.secrets);
        const session = await deps.client.sessions.create({
          ...(args.provider !== undefined ? { provider: args.provider } : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
          ...(args.size !== undefined ? { size: args.size } : {}),
          ...(args.image !== undefined ? { image: args.image } : {}),
          ...(args.require !== undefined ? { require: args.require } : {}),
          ...(args.ttl_seconds !== undefined
            ? { ttlSeconds: args.ttl_seconds }
            : {}),
          ...(args.visibility !== undefined
            ? { visibility: args.visibility }
            : {}),
          ...(envPayload.env ? { env: envPayload.env } : {}),
          ...(envPayload.secrets ? { secrets: envPayload.secrets } : {}),
          ...(args.idempotency_key !== undefined
            ? { idempotencyKey: args.idempotency_key }
            : {}),
          ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
          signal: ctx.mcpReq.signal,
        });
        if (ctx.mcpReq.signal.aborted) {
          await session.close().catch(() => {});
          throw createAbortError();
        }
        let detail: SessionDetail;
        try {
          detail = await session.refresh({ signal: ctx.mcpReq.signal });
        } catch {
          if (ctx.mcpReq.signal.aborted) {
            await session.close().catch(() => {});
            throw createAbortError();
          }
          detail = {
            session: session.info,
            commands: [],
            logs: [],
            leases: [],
            nextAfterSeq: 0,
          };
        }
        return formatSessionDetailResult(
          detail,
          args.response_format,
          toolSecrets,
        );
      });
    },
  );

  server.registerTool(
    "kubik_list_sessions",
    {
      title: "List Kubik Sessions",
      description:
        "List active and recent stateful Sessions with pagination (limit and offset) and Sandbox Lease status.",
      inputSchema: z
        .strictObject({
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .default(20)
            .describe(
              "Maximum number of Sessions to return (1..100, default 20)",
            ),
          offset: z
            .number()
            .int()
            .min(0)
            .max(99)
            .default(0)
            .describe("Number of Sessions to skip for pagination (0..99)"),
          response_format: ResponseFormatSchema,
        })
        .refine(({ limit, offset }) => offset + limit <= 100, {
          message: "offset + limit must be <= 100",
        }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ limit, offset, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const fetchLimit = Math.min(100, offset + limit + 1);
        const raw = await deps.client.sessions.list({
          limit: fetchLimit,
          signal: ctx.mcpReq.signal,
        });
        const pageItems = raw.slice(offset, offset + limit);
        const hasMoreSource =
          offset + limit < 100 && raw.length > offset + limit;
        return paginateAndBoundList(
          pageItems,
          hasMoreSource,
          offset,
          response_format,
          (items, hasMore, nextOffset) =>
            formatSessionListMarkdown(items, offset, hasMore, nextOffset),
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_get_session",
    {
      title: "Get Kubik Session",
      description:
        "Inspect a stateful Session's status, Provider, TTL deadline, Session Commands, Sandbox Leases, and incremental logs.",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Session ID"),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Optional sequence cursor; return only logs with seq > after_seq",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session_id, after_seq, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const detail = await deps.client.sessions.get(session_id, {
          ...(after_seq !== undefined ? { afterSeq: after_seq } : {}),
          ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
          signal: ctx.mcpReq.signal,
        });
        return formatSessionDetailResult(
          detail,
          response_format,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_get_session_preview",
    {
      title: "Get Kubik Session Preview URL",
      description:
        "Get a headerless HTTPS URL for a listening port on a ready Session. Auto prefers signed access when supported and otherwise uses public access. Anyone with a signed URL can use it while valid. Public access on Daytona makes the whole sandbox public.",
      inputSchema: z.strictObject({
        sessionId: z.string().min(1).describe("Active ready Session ID"),
        port: z.number().int().min(1).max(65535).describe("Listening port"),
        access: PreviewAccessRequestSchema.optional(),
        ttlSeconds: z
          .number()
          .positive()
          .optional()
          .describe(
            "Requested preview TTL in seconds where supported (default 900, capped by the remaining Session lifetime)",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ sessionId, port, access, ttlSeconds, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const session = await attachSession(deps, sessionId, ctx.mcpReq.signal);
        const preview = await session.getPreviewUrl(port, {
          ...(access !== undefined ? { access } : {}),
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          signal: ctx.mcpReq.signal,
        });
        return formatSessionPreviewResult(preview, response_format);
      }),
  );

  server.registerTool(
    "kubik_renew_session_ttl",
    {
      title: "Renew Kubik Session TTL",
      description:
        "Extend an active Session's TTL deadline (bounded by the 24h hard ceiling from Session creation).",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Active Session ID"),
        ttl_seconds: z
          .number()
          .int()
          .min(60)
          .max(86_400)
          .describe(
            "Requested new TTL from now in seconds (60 to 14400 by default via SESSION_MAX_TTL_SECONDS, hard ceiling 86400)",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session_id, ttl_seconds, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const renewed = await session.renewTtl(ttl_seconds, {
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          renewed,
          formatSessionRenewMarkdown,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_close_session",
    {
      title: "Close or Kill Kubik Session",
      description:
        "Tear down a stateful Session and release its Sandbox Lease. By default (force=false) settles final usage cost cleanly; pass force=true to kill immediately without awaiting usage settlement.",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Session ID to close or kill"),
        force: z
          .boolean()
          .default(false)
          .describe(
            "If true, calls kill() immediately instead of graceful close() with usage settlement",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session_id, force, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const opts = {
          ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
          signal: ctx.mcpReq.signal,
        };
        const res = force
          ? await deps.client.sessions.kill(session_id, opts)
          : await deps.client.sessions.close(session_id, opts);
        return buildToolResponse(
          response_format,
          res,
          formatSessionCloseMarkdown,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_exec_session",
    {
      title: "Execute Foreground Session Command",
      description: `Run a bounded foreground command (up to 300 seconds) inside an active ready Session and return exit code, stdout, and stderr directly.

For long-running (>300s) processes, dev servers, or background builds, use kubik_start_session_command instead.

Pass env for non-secret variables and secrets for credentials scoped to this command only. Secret values are never persisted and are redacted from the returned output.`,
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Active ready Session ID"),
        command: z.string().min(1).describe("Command to run synchronously"),
        runtime: RuntimeSchema.optional(),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional working directory inside the sandbox (prefer /tmp/...)",
          ),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(300)
          .optional()
          .describe("Foreground timeout in seconds (1..300)"),
        env: SessionEnvSchema,
        secrets: SessionSecretsSchema,
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        session_id,
        command,
        runtime,
        cwd,
        timeout_seconds,
        env,
        secrets,
        response_format,
      },
      ctx,
    ) => {
      const toolSecrets = withSessionSecrets(deps.knownSecrets, secrets);
      return await executeTool(toolSecrets, async () => {
        const envPayload = resolveSessionEnvPayload(env, secrets);
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const result = await session.exec(command, {
          ...(runtime !== undefined ? { runtime } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(timeout_seconds !== undefined
            ? { timeoutSeconds: timeout_seconds }
            : {}),
          ...(envPayload.env ? { env: envPayload.env } : {}),
          ...(envPayload.secrets ? { secrets: envPayload.secrets } : {}),
          signal: ctx.mcpReq.signal,
        });
        return formatSessionExecResult(
          session_id,
          result,
          response_format,
          toolSecrets,
          envPayload.names,
        );
      });
    },
  );

  server.registerTool(
    "kubik_start_session_command",
    {
      title: "Start Detached Session Command",
      description:
        "Launch a detached background Session Command (supports 1h+ builds, test suites, and servers; max 4 concurrent active commands per Session). Returns immediately with commandId; poll or await completion via kubik_get_session_command. Pass env for non-secret variables and secrets for credentials scoped to this command only; secret values are never persisted and are redacted from streamed and stored logs.",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Active ready Session ID"),
        command: z
          .string()
          .min(1)
          .describe("Command to start in the background"),
        runtime: RuntimeSchema.optional(),
        cwd: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional working directory inside the sandbox (prefer /tmp/...)",
          ),
        env: SessionEnvSchema,
        secrets: SessionSecretsSchema,
        idempotency_key: IdempotencyKeySchema,
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        session_id,
        command,
        runtime,
        cwd,
        env,
        secrets,
        idempotency_key,
        response_format,
      },
      ctx,
    ) => {
      const toolSecrets = withSessionSecrets(deps.knownSecrets, secrets);
      return await executeTool(toolSecrets, async () => {
        const envPayload = resolveSessionEnvPayload(env, secrets);
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const handle = await session.startCommand(command, {
          ...(runtime !== undefined ? { runtime } : {}),
          ...(cwd !== undefined ? { cwd } : {}),
          ...(envPayload.env ? { env: envPayload.env } : {}),
          ...(envPayload.secrets ? { secrets: envPayload.secrets } : {}),
          ...(idempotency_key !== undefined
            ? { idempotencyKey: idempotency_key }
            : {}),
          signal: ctx.mcpReq.signal,
        });
        const started = {
          commandId: handle.id,
          commandNumber: handle.commandNumber,
          status: handle.status,
          deduplicated: handle.deduplicated,
        };
        return buildToolResponse(
          response_format,
          { sessionId: handle.sessionId, ...started, ...envPayload.names },
          (safe) =>
            formatSessionCommandStartedMarkdown(
              safe.sessionId,
              safe,
              envPayload.names,
            ),
          toolSecrets,
        );
      });
    },
  );

  server.registerTool(
    "kubik_get_session_command",
    {
      title: "Get or Wait for Detached Session Command",
      description:
        "Inspect a detached Session Command's status and incremental logs (pass after_seq), or set wait=true to stream progress until the command finishes.",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Session ID"),
        command_id: z
          .string()
          .min(1)
          .describe("Session Command ID from kubik_start_session_command"),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional sequence cursor when wait=false"),
        wait: z
          .boolean()
          .default(false)
          .describe(
            "Wait until the detached Session Command completes (default false)",
          ),
        wait_timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(14_400_000)
          .optional()
          .describe("Wait ceiling in milliseconds when wait=true"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (
      {
        session_id,
        command_id,
        after_seq,
        wait,
        wait_timeout_ms,
        response_format,
      },
      ctx,
    ) =>
      executeTool(deps.knownSecrets, async () => {
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        if (wait) {
          const progress = createProgressReporter(ctx, deps.knownSecrets);
          progress.report(`Waiting for Session Command ${command_id}...`);
          const detail = await session.waitCommand(command_id, {
            ...(wait_timeout_ms !== undefined
              ? { timeoutMs: wait_timeout_ms }
              : {}),
            signal: ctx.mcpReq.signal,
            onStdout: (chunk) =>
              progress.report(`[stream] stdout: ${chunk.slice(0, 120)}`),
            onStderr: (chunk) =>
              progress.report(`[stream] stderr: ${chunk.slice(0, 120)}`),
          });
          progress.report(`Session Command ${detail.command.status}`);
          return formatSessionCommandDetailResult(
            detail,
            response_format,
            deps.knownSecrets,
          );
        }

        const detail = await session.getCommand(command_id, {
          ...(after_seq !== undefined ? { afterSeq: after_seq } : {}),
          signal: ctx.mcpReq.signal,
        });
        return formatSessionCommandDetailResult(
          detail,
          response_format,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_kill_session_command",
    {
      title: "Kill Detached Session Command",
      description:
        "Terminate a running detached Session Command inside a Session without closing the parent Session.",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Session ID"),
        command_id: z
          .string()
          .min(1)
          .describe("Detached Session Command ID to kill"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session_id, command_id, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const res = await session.killCommand(command_id, {
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          { sessionId: session_id, ...res },
          (safe) => formatSessionCommandKillMarkdown(safe.sessionId, safe),
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_write_session_file",
    {
      title: "Write Inline File to Kubik Session",
      description: `Write inline UTF-8 text or base64 bytes directly into a file inside an active Session (max 1 MiB decoded). Never accesses the host filesystem; prefer /tmp/... paths for cross-Provider portability.`,
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Active ready Session ID"),
        path: SandboxPathSchema,
        content: z
          .string()
          .describe("Inline file content encoded as utf8 text or base64"),
        encoding: z
          .enum(["utf8", "base64"])
          .default("utf8")
          .describe(
            "Encoding of the inline content ('utf8' default or 'base64')",
          ),
        timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(600_000)
          .optional()
          .describe("Optional file transfer timeout in milliseconds"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (
      { session_id, path, content, encoding, timeout_ms, response_format },
      ctx,
    ) =>
      executeTool(deps.knownSecrets, async () => {
        const bytes = decodeInlinePayload(content, encoding);
        if (bytes.byteLength > MAX_INLINE_FILE_WRITE_BYTES) {
          throw new Error(
            `Inline file write exceeds ${MAX_INLINE_FILE_WRITE_BYTES} bytes (got ${bytes.byteLength} bytes). Split into smaller files.`,
          );
        }
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const res = await session.files.write(path, bytes, {
          ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          { sessionId: session_id, ...res },
          (safe) => formatFileWriteMarkdown(safe.sessionId, safe),
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_read_session_file",
    {
      title: "Read File from Kubik Session",
      description:
        "Read a file from inside an active Session and return it inline as utf8 text or base64 (large outputs are truncated cleanly with guidance to slice via kubik_exec_session).",
      inputSchema: z.strictObject({
        session_id: z.string().min(1).describe("Active ready Session ID"),
        path: SandboxPathSchema,
        encoding: z
          .enum(["utf8", "base64"])
          .default("utf8")
          .describe("Returned encoding ('utf8' default or 'base64')"),
        timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(600_000)
          .optional()
          .describe("Optional file transfer timeout in milliseconds"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session_id, path, encoding, timeout_ms, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const session = await attachSession(
          deps,
          session_id,
          ctx.mcpReq.signal,
        );
        const bytes = await session.files.read(path, {
          ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
          signal: ctx.mcpReq.signal,
        });
        let encodedContent: string;
        if (encoding === "base64") {
          const rawLatin1 = Buffer.from(bytes).toString("latin1");
          const scrubbedLatin1 = redactSensitiveText(
            rawLatin1,
            deps.knownSecrets,
          );
          encodedContent =
            scrubbedLatin1 !== rawLatin1
              ? Buffer.from(scrubbedLatin1, "latin1").toString("base64")
              : Buffer.from(bytes).toString("base64");
        } else {
          encodedContent = redactSensitiveText(
            new TextDecoder().decode(bytes),
            deps.knownSecrets,
          );
        }
        return formatFileReadResult({
          sessionId: session_id,
          path,
          encoding,
          byteLength: bytes.byteLength,
          encodedContent,
          format: response_format,
          knownSecrets: deps.knownSecrets,
        });
      }),
  );
}
