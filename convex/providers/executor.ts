"use node";

import { AsyncLocalStorage } from "node:async_hooks";
import { raceCreateWithDeadline } from "@kubik-dev/sdk/providers/deadline";
import { createStreamRedactor } from "@kubik-dev/sdk/providers/streamRedactor";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { resolveWorkspaceKey } from "../ownership";
import { resolveProviderSizeEntry } from "../routing/engine";
import {
  ProviderAdapterError,
  type ProviderCredentials,
  type ProviderId,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  estimateRunCostUsd,
  settleRunCostUsd,
} from "./adapter";
import {
  createLateCreateCleanupTracker,
  type LateCreateCleanupTracker,
} from "./lateCreateCleanup";
import { getNodeProviderAdapter } from "./nodeRegistry";
import {
  collectSecrets,
  redactBackendText,
  reportBackendError,
} from "./sentry";

const FLUSH_INTERVAL_MS = 200;
const FLUSH_BATCH_THRESHOLD = 20;
const MAX_CHUNKS_PER_MUTATION = 100;
const MAX_RUN_LOG_CHUNKS = 2_000;
const MAX_RUN_LOG_BYTES = 512 * 1024;
const CANCEL_POLL_MS = 500;
const textEncoder = new TextEncoder();

class RunCancelledError extends Error {
  constructor() {
    super("Run cancelled while executing");
    this.name = "RunCancelledError";
  }
}

/** Scrub any user-supplied BYOK API keys, workspaces, or token prefixes from log text or errors. */
export function redactByokSecrets(
  text: string,
  creds?: ProviderCredentials,
): string {
  if (!text) return text;
  return redactBackendText(text, creds);
}

export { raceCreateWithDeadline };

async function createWithOptionalDeadline(
  adapter: SandboxProviderAdapter,
  spec: SandboxCreateSpec,
  quickFallbackMs: number | null,
  creds?: ProviderCredentials,
  onTimeoutKill?: (promise: Promise<void>) => void,
  onKillFallback?: (sandboxRef: string) => Promise<void>,
): Promise<SandboxHandle> {
  return await raceCreateWithDeadline({
    providerId: adapter.descriptor.id,
    providerName: adapter.descriptor.name,
    spec,
    quickFallbackMs,
    timeoutLabel: "Boot",
    create: (specWithSignal) => adapter.create(specWithSignal, creds),
    onTimeoutKill,
    onKillFallback,
  });
}

async function execWithCancellationMonitor(
  ctx: ActionCtx,
  runId: Id<"runs">,
  handle: SandboxHandle,
  command: string,
  timeoutSeconds: number,
  onStdout: (chunk: string) => void,
  onStderr: (chunk: string) => void,
) {
  let execFinished = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollsRemaining = Math.ceil((timeoutSeconds * 1000) / CANCEL_POLL_MS) + 4;

  const execPromise = handle.exec(command, {
    timeoutSeconds,
    onStdout,
    onStderr,
  });

  const snapshotRunner =
    typeof AsyncLocalStorage?.snapshot === "function"
      ? AsyncLocalStorage.snapshot()
      : undefined;
  const runSnapshot = (fn: () => void) => {
    if (snapshotRunner) {
      snapshotRunner(fn);
      return;
    }
    fn();
  };

  // Prevent unhandled rejection if cancellation fires before handle.exec rejects.
  void execPromise.catch(() => {});

  const cancelPromise = new Promise<never>((_, reject) => {
    const scheduleNext = () => {
      if (execFinished || pollsRemaining <= 0) {
        return;
      }
      pollsRemaining -= 1;
      pollTimer = setTimeout(() => {
        runSnapshot(() => {
          void (async () => {
            if (execFinished) return;
            try {
              const latest = await ctx.runQuery(internal.runs.internalGetRun, {
                runId,
              });
              if (execFinished) return;
              if (
                !latest ||
                latest.cancelRequestedAt !== null ||
                latest.status === "killed" ||
                latest.status === "timed_out"
              ) {
                execFinished = true;
                // Unwind Promise.race so executeRunCandidates's finally performs the single awaited kill.
                reject(new RunCancelledError());
                return;
              }
            } catch {
              // Continue polling until exec finishes or poll budget expires.
            }
            if (!execFinished) {
              scheduleNext();
            }
          })();
        });
      }, CANCEL_POLL_MS);
    };

    scheduleNext();
  });

  try {
    return await Promise.race([execPromise, cancelPromise]);
  } finally {
    execFinished = true;
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
    }
  }
}

/** Execute ordered candidate providers for a run with live log streaming and failover. */
export async function executeRunCandidates(
  ctx: ActionCtx,
  args: {
    runId: Id<"runs">;
    candidateProviders: ProviderId[];
    quickFallbackMs: number | null;
    credentials?: ProviderCredentials;
    skipReaper?: boolean;
  },
): Promise<null> {
  const redact = (value: string) => redactByokSecrets(value, args.credentials);
  const pendingTimeoutKills: Array<Promise<void>> = [];
  const lateCleanups: LateCreateCleanupTracker[] = [];

  try {
    for (let index = 0; index < args.candidateProviders.length; index++) {
      const run = await ctx.runQuery(internal.runs.internalGetRun, {
        runId: args.runId,
      });
      if (
        !run ||
        run.cancelRequestedAt !== null ||
        run.status === "killed" ||
        run.status === "timed_out"
      ) {
        return null;
      }

      const providerId = args.candidateProviders[index];
      const attemptNumber = index + 1;
      const hasMoreCandidates = index < args.candidateProviders.length - 1;
      const nextProviderId = hasMoreCandidates
        ? args.candidateProviders[index + 1]
        : undefined;

      const faultDoc = await ctx.runQuery(
        internal.providers.internalGetProviderFault,
        {
          workspaceKey: resolveWorkspaceKey(run.ownerId ?? null),
          providerId,
        },
      );
      const adapter = getNodeProviderAdapter(providerId);

      const attemptId = await ctx.runMutation(
        internal.runs.internalBeginAttempt,
        {
          runId: args.runId,
          providerId,
          attemptNumber,
        },
      );
      if (!attemptId) {
        return null;
      }

      let handle: SandboxHandle | null = null;
      let leaseId: Id<"sandboxLeases"> | null = null;
      const bootStartedAt = Date.now();
      let bootMs = 0;
      let execStartedAt = 0;

      const pendingChunks: Array<{
        stream: "stdout" | "stderr" | "system";
        text: string;
        ts: number;
      }> = [];
      let totalLogChunks = 0;
      let totalLogBytes = 0;
      let truncatedNoticeQueued = false;
      let lastFlushAt = Date.now();
      let flushChain: Promise<void> = Promise.resolve();

      // Separate cross-chunk redactors per attempt and stream: a secret split
      // across consecutive chunks or ANSI-obfuscated never reaches `runLogs`.
      const attemptSecrets = collectSecrets(args.credentials);
      const stdoutRedactor = createStreamRedactor({
        extraSecrets: attemptSecrets,
      });
      const stderrRedactor = createStreamRedactor({
        extraSecrets: attemptSecrets,
      });

      const drainPendingInSlices = async () => {
        while (pendingChunks.length > 0) {
          const batch = pendingChunks.splice(0, MAX_CHUNKS_PER_MUTATION);
          lastFlushAt = Date.now();
          await ctx.runMutation(internal.runs.internalAppendLogs, {
            runId: args.runId,
            attemptId,
            chunks: batch,
          });
        }
      };

      const enqueueFlush = () => {
        flushChain = flushChain.then(
          drainPendingInSlices,
          drainPendingInSlices,
        );
        return flushChain;
      };

      const flushLogs = async () => {
        await enqueueFlush();
      };

      const pushLogChunk = (
        stream: "stdout" | "stderr",
        redactedChunk: string,
      ) => {
        // Raw chunks were already scrubbed by the stream redactor; only the
        // trailing newline is normalized here so stored chunks stay line-based.
        const cleaned = redactedChunk.replace(/\n$/, "");
        const chunkBytes = textEncoder.encode(cleaned).byteLength;
        if (
          totalLogChunks >= MAX_RUN_LOG_CHUNKS ||
          totalLogBytes + chunkBytes > MAX_RUN_LOG_BYTES
        ) {
          if (!truncatedNoticeQueued) {
            truncatedNoticeQueued = true;
            pendingChunks.push({
              stream: "system",
              text: "[logs truncated: per-run streaming cap reached]",
              ts: Date.now(),
            });
          }
          return;
        }

        totalLogChunks += 1;
        totalLogBytes += chunkBytes;
        pendingChunks.push({
          stream,
          text: cleaned,
          ts: Date.now(),
        });

        const now = Date.now();
        if (
          pendingChunks.length >= FLUSH_BATCH_THRESHOLD ||
          now - lastFlushAt >= FLUSH_INTERVAL_MS
        ) {
          void enqueueFlush().catch(() => {});
        }
      };

      /** Releases each redactor's held-back tail so no non-secret text is dropped. */
      const flushStreamRedactors = () => {
        const stdoutTail = stdoutRedactor.flush();
        if (stdoutTail !== "") {
          pushLogChunk("stdout", stdoutTail);
        }
        const stderrTail = stderrRedactor.flush();
        if (stderrTail !== "") {
          pushLogChunk("stderr", stderrTail);
        }
      };

      const pushRedactedChunk = (
        stream: "stdout" | "stderr",
        rawChunk: string,
      ) => {
        const redactor = stream === "stdout" ? stdoutRedactor : stderrRedactor;
        const safeChunk = redactor.push(rawChunk);
        if (safeChunk === "") {
          return;
        }
        pushLogChunk(stream, safeChunk);
      };

      let shouldFailover = false;
      let cancelledMidExec = false;
      const sizeEntry = run.size
        ? (resolveProviderSizeEntry(
            { providerId, sizeTable: adapter.descriptor.sizeTable },
            run.size,
          ) ?? undefined)
        : undefined;

      try {
        if (run.size && !sizeEntry) {
          // Like Session boot: an adapter without an entry for the size is an
          // infra failure, so failover moves on to the next candidate.
          throw new ProviderAdapterError(
            providerId,
            "infra",
            `Provider "${adapter.descriptor.name}" does not support size "${run.size}"`,
          );
        }

        const timeoutSeconds = Math.max(
          5,
          Math.round((run.ttlDeadlineAt - run.createdAt) / 1000),
        );
        const attemptTtlDeadlineAt = Date.now() + timeoutSeconds * 1000;

        const lateCleanup = createLateCreateCleanupTracker({
          providerId,
          byokOnly: args.credentials?.byokOnly === true,
          enqueueKillRetry: (sandboxRef) =>
            ctx.runMutation(internal.sessions.internalEnqueueKillRetry, {
              providerId,
              sandboxRef,
            }),
        });
        lateCleanups.push(lateCleanup);
        handle = await createWithOptionalDeadline(
          adapter,
          {
            runId: args.runId,
            attemptNumber,
            timeoutSeconds,
            runtime: run.runtime,
            ...(sizeEntry ? { size: sizeEntry } : {}),
            faultMode: faultDoc.faultMode,
            faultSlowBootMs: faultDoc.faultSlowBootMs,
            trackPendingCleanup: lateCleanup.track,
          },
          hasMoreCandidates ? args.quickFallbackMs : null,
          args.credentials,
          (killPromise) => {
            pendingTimeoutKills.push(killPromise);
          },
          async (sandboxRef) => {
            if (!args.credentials?.byokOnly) {
              await ctx.runMutation(
                internal.sessions.internalEnqueueKillRetry,
                {
                  providerId,
                  sandboxRef,
                },
              );
            }
          },
        );
        bootMs = Math.max(1, Date.now() - bootStartedAt);

        const markResult = await ctx.runMutation(
          internal.runs.internalMarkRunning,
          {
            runId: args.runId,
            attemptId,
            providerId,
            sandboxRef: handle.nativeId,
            bootMs,
            ttlDeadlineAt: attemptTtlDeadlineAt,
            skipReaper: args.skipReaper,
          },
        );
        leaseId = markResult.leaseId;
        if (markResult.aborted) {
          return null;
        }

        execStartedAt = Date.now();
        const execResult = await execWithCancellationMonitor(
          ctx,
          args.runId,
          handle,
          run.command,
          timeoutSeconds,
          (chunk) => pushRedactedChunk("stdout", chunk),
          (chunk) => pushRedactedChunk("stderr", chunk),
        );

        flushStreamRedactors();
        await flushLogs();

        const totalMs = bootMs + execResult.durationMs;
        const costUsd = await settleRunCostUsd(
          handle,
          estimateRunCostUsd(adapter.descriptor, totalMs, sizeEntry),
        );
        const isSuccess = execResult.exitCode === 0;

        await ctx.runMutation(internal.runs.internalCompleteAttempt, {
          runId: args.runId,
          attemptId,
          providerId,
          status: execResult.timedOut
            ? "timed_out"
            : isSuccess
              ? "succeeded"
              : "failed",
          bootMs,
          execMs: execResult.durationMs,
          costUsd,
          exitCode: execResult.exitCode,
          failureClass: isSuccess ? null : "command",
          errorMessage: isSuccess
            ? null
            : execResult.timedOut
              ? `Command timed out after ${timeoutSeconds}s`
              : `Process exited with code ${execResult.exitCode}`,
          finalizeRun: true,
          faultInjected: faultDoc.faultMode !== "none",
        });
      } catch (error) {
        flushStreamRedactors();
        await flushLogs().catch(() => {});
        if (error instanceof RunCancelledError) {
          cancelledMidExec = true;
          const execMs = execStartedAt
            ? Math.max(1, Date.now() - execStartedAt)
            : 0;
          const costUsd = execStartedAt
            ? await settleRunCostUsd(
                handle,
                estimateRunCostUsd(
                  adapter.descriptor,
                  bootMs + execMs,
                  sizeEntry,
                ),
              )
            : 0;
          await ctx.runMutation(internal.runs.internalCompleteAttempt, {
            runId: args.runId,
            attemptId,
            providerId,
            status: "failed",
            bootMs,
            execMs,
            costUsd,
            exitCode: null,
            failureClass: null,
            errorMessage: null,
            finalizeRun: false,
            faultInjected: faultDoc.faultMode !== "none",
          });
        } else {
          const failureClass =
            error instanceof ProviderAdapterError
              ? error.failureClass
              : "infra";
          const rawMessage =
            error instanceof Error ? error.message : "Sandbox execution failed";
          const message = redact(rawMessage);
          const now = Date.now();
          const elapsed = Math.max(1, now - bootStartedAt);
          const finalBootMs = bootMs || elapsed;
          const ranExec = execStartedAt > 0 && bootMs > 0;
          const measuredExecMs = ranExec ? Math.max(1, now - execStartedAt) : 0;
          const measuredCostUsd = ranExec
            ? await settleRunCostUsd(
                handle,
                estimateRunCostUsd(
                  adapter.descriptor,
                  finalBootMs + measuredExecMs,
                  sizeEntry,
                ),
              )
            : 0;

          pendingChunks.push({
            stream: "stderr",
            text: message,
            ts: now,
          });
          await flushLogs().catch(() => {});

          shouldFailover =
            !ranExec && failureClass === "infra" && hasMoreCandidates;

          await reportBackendError({
            error,
            message,
            level: failureClass === "infra" ? "error" : "warning",
            tags: {
              component: "executor",
              providerId,
              failureClass,
              byok: String(Boolean(args.credentials?.byokOnly)),
              failover: String(shouldFailover),
            },
            extra: {
              runId: String(args.runId),
              attemptNumber,
              bootMs: finalBootMs,
              execMs: measuredExecMs,
            },
            credentials: args.credentials,
          });

          await ctx.runMutation(internal.runs.internalCompleteAttempt, {
            runId: args.runId,
            attemptId,
            providerId,
            status: "failed",
            bootMs: finalBootMs,
            execMs: measuredExecMs,
            costUsd: measuredCostUsd,
            exitCode: null,
            failureClass,
            errorMessage: message,
            finalizeRun: !shouldFailover,
            failoverTargetProvider: shouldFailover ? nextProviderId : undefined,
            faultInjected: faultDoc.faultMode !== "none",
          });
        }
      } finally {
        if (handle) {
          try {
            await handle.kill();
          } catch {
            if (!args.credentials?.byokOnly) {
              await ctx
                .runMutation(internal.sessions.internalEnqueueKillRetry, {
                  providerId,
                  sandboxRef: handle.nativeId,
                })
                .catch(() => {});
            }
          }
          if (leaseId) {
            await ctx.runMutation(internal.runs.internalReleaseLease, {
              leaseId,
              runId: args.runId,
              attemptId,
              providerId,
              sandboxRef: handle.nativeId,
            });
          }
        }
      }

      if (cancelledMidExec) {
        return null;
      }

      if (!shouldFailover) {
        break;
      }
    }
  } finally {
    if (pendingTimeoutKills.length > 0) {
      await Promise.allSettled(pendingTimeoutKills);
    }
    // Concurrently: one slow follow-up must not serialize the rest.
    await Promise.allSettled(
      lateCleanups.map((lateCleanup) => lateCleanup.settle()),
    );
  }

  return null;
}
