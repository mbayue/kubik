/// <reference types="vite/client" />
import actionRetrierTest from "@convex-dev/action-retrier/test";
import cascadeDeleteTest from "@convex-dev/cascade-delete/test";
import rateLimiterTest from "@convex-dev/rate-limiter/test";
import shardedCounterTest from "@convex-dev/sharded-counter/test";
import { convexTest } from "convex-test";
import { vi } from "vitest";
import {
  ProviderAdapterError,
  type DetachedPollResult,
  type ExecOptions,
  type ExecResult,
  type ProviderCredentials,
  type ProviderId,
  type ProviderRegistry,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "./providers/adapter";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  normalizeArchiveEntryPath,
} from "./providers/archive";
import { PROVIDER_CATALOG } from "./providers/registry";
import schema from "./schema";

export const modules = import.meta.glob(["./**/*.ts", "!./**/*.test.ts"]);

export function createKubikConvexTest() {
  const t = convexTest(schema, modules);
  actionRetrierTest.register(t);
  rateLimiterTest.register(t);
  shardedCounterTest.register(t);
  cascadeDeleteTest.register(t);
  return t;
}

/**
 * Sharded rate-limit buckets sample two random shards per call. Pinning
 * `Math.random` to 0 makes every call use shards 0 and 1, so a sharded bucket
 * of capacity N drains deterministically after N / 2 units. Call the returned
 * function to restore `Math.random`.
 */
export function pinRateLimiterShards(): () => void {
  const spy = vi.spyOn(Math, "random").mockReturnValue(0);
  return () => spy.mockRestore();
}

export interface MockProviderOptions {
  configured?: boolean | ((creds?: ProviderCredentials) => boolean);
  bootDelayMs?: number;
  execDelayMs?: number;
  fixedExecMs?: number;
  onCreateSpec?: (spec: SandboxCreateSpec) => void;
  onCreateCreds?: (creds?: ProviderCredentials) => void;
  emittedStdoutLine?: string;
  detachedSteps?: number;
  usageSummary?:
    | ProviderUsageSummary
    | ((sandboxRef: string) => ProviderUsageSummary | null);
}

export interface MockProviderHandle {
  adapter: SandboxProviderAdapter;
  createCalls: number;
  sessionCreateCalls: number;
  killByRefCalls: string[];
  handleKillCalls: string[];
  getFiles: (sandboxRef: string) => Map<string, Uint8Array> | undefined;
}

const textDecoder = new TextDecoder();

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function evaluateMockCommand(
  providerId: ProviderId,
  command: string,
  files: Map<string, Uint8Array>,
  emittedStdoutLine?: string,
): { exitCode: number; stdout: string; stderr: string } {
  const trimmed = command.trim();

  if (emittedStdoutLine !== undefined) {
    const exitMatch = /\bexit\s+(\d+)\b/i.exec(trimmed);
    const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : 0;
    return {
      exitCode,
      stdout: emittedStdoutLine,
      stderr:
        exitCode === 0
          ? ""
          : `[${providerId}] command exited with status ${exitCode}\n`,
    };
  }

  const catMatch = /^cat\s+([^\s;|&]+)$/.exec(trimmed);
  if (catMatch) {
    const safePath = assertSafeSandboxPath(catMatch[1]);
    const fileBytes = files.get(safePath);
    if (!fileBytes) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `cat: ${safePath}: No such file or directory\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: textDecoder.decode(fileBytes),
      stderr: "",
    };
  }

  // `rm -f '<path>'` as issued by the session env helpers (ADR-0012 cleanup).
  const rmMatch = /^rm\s+(?:-[a-zA-Z]+\s+)?'([^']+)'$/.exec(trimmed);
  if (rmMatch) {
    files.delete(assertSafeSandboxPath(rmMatch[1]));
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  const lsMatch = /^ls(?:\s+([^\s;|&]+))?$/.exec(trimmed);
  if (lsMatch) {
    const targetDir = lsMatch[1] ? assertSafeSandboxPath(lsMatch[1]) : "/";
    const prefix = targetDir === "/" ? "/" : `${targetDir}/`;
    const matched = [...files.keys()]
      .filter((p) => p.startsWith(prefix) || p === targetDir)
      .sort();
    return {
      exitCode: 0,
      stdout: matched.length > 0 ? `${matched.join("\n")}\n` : "",
      stderr: "",
    };
  }

  const exitMatch = /\bexit\s+(\d+)\b/i.exec(trimmed);
  if (exitMatch) {
    const code = Number.parseInt(exitMatch[1], 10);
    return {
      exitCode: code,
      stdout: trimmed.includes("echo") ? `[${providerId}] ${trimmed}\n` : "",
      stderr:
        code === 0
          ? ""
          : `[${providerId}] command exited with status ${code}\n`,
    };
  }

  if (trimmed.includes("uname")) {
    return {
      exitCode: 0,
      stdout: "Linux kubik-sandbox 6.8.0-x86_64 GNU/Linux\n",
      stderr: "",
    };
  }

  return {
    exitCode: 0,
    stdout: `[${providerId}] ok: ${trimmed}\n`,
    stderr: "",
  };
}

export function createMockProviderAdapter(
  providerId: ProviderId,
  opts: MockProviderOptions = {},
): MockProviderHandle {
  const descriptor = PROVIDER_CATALOG.find((p) => p.id === providerId);
  if (!descriptor) {
    throw new Error(`Unknown provider descriptor: ${providerId}`);
  }

  const bootDelayMs = opts.bootDelayMs ?? 0;
  const execDelayMs = opts.execDelayMs ?? 0;
  const detachedSteps = Math.max(1, opts.detachedSteps ?? 2);

  let sandboxSeq = 0;
  let detachedSeq = 0;

  const sessionFiles = new Map<string, Map<string, Uint8Array>>();
  const detachedJobs = new Map<
    string,
    {
      command: string;
      step: number;
      killed: boolean;
      exitCode: number;
    }
  >();

  const state: Omit<MockProviderHandle, "adapter"> = {
    createCalls: 0,
    sessionCreateCalls: 0,
    killByRefCalls: [],
    handleKillCalls: [],
    getFiles: (sandboxRef: string) => sessionFiles.get(sandboxRef),
  };

  function makeSessionHandle(ref: string): SessionSandboxHandle {
    const existing = sessionFiles.get(ref);
    const files = existing ?? new Map<string, Uint8Array>();
    if (!existing) {
      sessionFiles.set(ref, files);
    }

    return {
      nativeId: ref,
      async exec(command: string, execOpts: ExecOptions): Promise<ExecResult> {
        const started = Date.now();
        await waitMs(execDelayMs);
        const out = evaluateMockCommand(
          providerId,
          command,
          files,
          opts.emittedStdoutLine,
        );
        if (out.stdout) {
          execOpts.onStdout?.(out.stdout);
        }
        if (out.stderr) {
          execOpts.onStderr?.(out.stderr);
        }
        return {
          exitCode: out.exitCode,
          stdout: out.stdout,
          stderr: out.stderr,
          durationMs: opts.fixedExecMs ?? Math.max(1, Date.now() - started),
        };
      },
      async startDetached(command: string) {
        detachedSeq += 1;
        const remoteCommandRef = `${providerId}-cmd-${detachedSeq}`;
        const exitMatch = /\bexit\s+(\d+)\b/i.exec(command);
        const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : 0;
        detachedJobs.set(remoteCommandRef, {
          command,
          step: 0,
          killed: false,
          exitCode,
        });
        return { remoteCommandRef, pid: 1000 + detachedSeq };
      },
      async pollDetached(
        remoteCommandRef,
        pollOpts,
      ): Promise<DetachedPollResult> {
        const job = detachedJobs.get(remoteCommandRef);
        if (!job || job.killed) {
          return {
            status: "lost",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: pollOpts.stdoutOffset,
            nextStderrOffset: pollOpts.stderrOffset,
          };
        }
        job.step += 1;
        const chunk = `[${providerId}] step ${job.step}/${detachedSteps}: ${job.command}\n`;
        const nextStdoutOffset = pollOpts.stdoutOffset + chunk.length;
        if (job.step >= detachedSteps) {
          return {
            status: "exited",
            exitCode: job.exitCode,
            stdoutChunk: chunk,
            stderrChunk: "",
            nextStdoutOffset,
            nextStderrOffset: pollOpts.stderrOffset,
          };
        }
        return {
          status: "running",
          stdoutChunk: chunk,
          stderrChunk: "",
          nextStdoutOffset,
          nextStderrOffset: pollOpts.stderrOffset,
        };
      },
      async killDetached(remoteCommandRef) {
        const job = detachedJobs.get(remoteCommandRef);
        if (job) {
          job.killed = true;
        }
      },
      async writeFile(path, bytes) {
        files.set(assertSafeSandboxPath(path), new Uint8Array(bytes));
      },
      async readFile(path, maxBytes) {
        const safePath = assertSafeSandboxPath(path);
        const data = files.get(safePath);
        if (!data) {
          throw new ProviderAdapterError(
            providerId,
            "infra",
            `File not found: ${safePath}`,
            404,
          );
        }
        if (data.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            providerId,
            "setup",
            `File exceeds max bytes (${maxBytes})`,
            413,
          );
        }
        return new Uint8Array(data);
      },
      async uploadArchive(dir, tarGzBytes) {
        const safeDir = assertSafeSandboxPath(dir);
        const base = safeDir === "/" ? "" : safeDir;
        const entries = await extractTarGz(tarGzBytes, 25 * 1024 * 1024);
        for (const entry of entries) {
          const dest = assertSafeSandboxPath(`${base}/${entry.path}`);
          files.set(dest, new Uint8Array(entry.bytes));
        }
      },
      async downloadArchive(dir, maxBytes) {
        const safeDir = assertSafeSandboxPath(dir);
        const prefix = safeDir === "/" ? "/" : `${safeDir}/`;
        const entries: Array<{ path: string; bytes: Uint8Array }> = [];
        for (const [filePath, bytes] of files.entries()) {
          if (filePath.startsWith(prefix)) {
            entries.push({
              path: normalizeArchiveEntryPath(filePath.slice(prefix.length)),
              bytes,
            });
          }
        }
        const tarGz = await createTarGz(entries);
        if (tarGz.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            providerId,
            "setup",
            `Archive exceeds max bytes (${maxBytes})`,
            413,
          );
        }
        return tarGz;
      },
      async renewTtl() {
        return { providerRenewed: true };
      },
      async getUsageSummary() {
        if (typeof opts.usageSummary === "function") {
          return opts.usageSummary(ref);
        }
        return opts.usageSummary ?? null;
      },
      async kill() {
        state.handleKillCalls.push(ref);
      },
    };
  }

  const isConfigured = (creds?: ProviderCredentials): boolean => {
    if (typeof opts.configured === "function") {
      return opts.configured(creds);
    }
    return opts.configured ?? true;
  };

  const adapter: SandboxProviderAdapter = {
    descriptor,
    configured: isConfigured,
    async create(spec, creds): Promise<SandboxHandle> {
      state.createCalls += 1;
      opts.onCreateSpec?.(spec);
      opts.onCreateCreds?.(creds);
      if (!isConfigured(creds)) {
        throw new ProviderAdapterError(
          providerId,
          "setup",
          `${descriptor.name} is not configured`,
          401,
        );
      }
      await waitMs(bootDelayMs);
      sandboxSeq += 1;
      const ref = `${providerId}-${spec.attemptNumber}-${sandboxSeq}`;
      return makeSessionHandle(ref);
    },
    async killByRef(sandboxRef) {
      state.killByRefCalls.push(sandboxRef);
    },
    async createSessionSandbox(spec, creds): Promise<SessionSandboxHandle> {
      state.sessionCreateCalls += 1;
      opts.onCreateCreds?.(creds);
      if (!isConfigured(creds)) {
        throw new ProviderAdapterError(
          providerId,
          "setup",
          `${descriptor.name} is not configured`,
          401,
        );
      }
      await waitMs(bootDelayMs);
      sandboxSeq += 1;
      const ref = `${providerId}-sess-${spec.attemptNumber}-${sandboxSeq}`;
      return makeSessionHandle(ref);
    },
    async connectSessionSandbox(
      sandboxRef,
      creds,
    ): Promise<SessionSandboxHandle> {
      if (!isConfigured(creds)) {
        throw new ProviderAdapterError(
          providerId,
          "setup",
          `${descriptor.name} is not configured`,
          401,
        );
      }
      return makeSessionHandle(sandboxRef);
    },
    async getUsageByRef(sandboxRef) {
      if (typeof opts.usageSummary === "function") {
        return opts.usageSummary(sandboxRef);
      }
      return opts.usageSummary ?? null;
    },
  };

  return {
    get createCalls() {
      return state.createCalls;
    },
    get sessionCreateCalls() {
      return state.sessionCreateCalls;
    },
    killByRefCalls: state.killByRefCalls,
    handleKillCalls: state.handleKillCalls,
    getFiles: state.getFiles,
    adapter,
  };
}

export function createMockProviderRegistry(
  options: {
    configured?: ProviderId[];
    mockOptions?: Partial<Record<ProviderId, MockProviderOptions>>;
    adapters?: Partial<ProviderRegistry>;
  } = {},
): ProviderRegistry {
  const configuredSet = new Set<ProviderId>(options.configured ?? []);
  const ids: ProviderId[] = ["daytona", "blaxel", "instabox", "boxd", "luxor"];

  const entries = ids.map((id) => {
    const overrideAdapter = options.adapters?.[id];
    if (overrideAdapter) {
      return [id, overrideAdapter] as const;
    }
    const perProviderOpts = options.mockOptions?.[id] ?? {};
    const mock = createMockProviderAdapter(id, {
      ...perProviderOpts,
      configured: perProviderOpts.configured ?? configuredSet.has(id),
    });
    return [id, mock.adapter] as const;
  });

  return Object.fromEntries(entries) as ProviderRegistry;
}
