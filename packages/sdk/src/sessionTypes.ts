import type { PreviewUrl, PreviewUrlOptions } from "./providers/adapter.js";
import type {
  Capability,
  FailureClass,
  LogStream,
  ProviderId,
  ResourceVisibility,
  RoutingStrategy,
  RunSource,
  Runtime,
  SandboxLeaseInfo,
  SandboxResources,
  SandboxSize,
} from "./types.js";

export type {
  PreviewAccess,
  PreviewAccessRequest,
  PreviewUrl,
  PreviewUrlOptions,
} from "./providers/adapter.js";

/** Granted API key scopes. */
export type ApiKeyScope = "runs" | "sessions:demo" | "sessions";

/** Lifecycle states for a Kubik stateful session. */
export type SessionStatus =
  | "queued"
  | "booting"
  | "ready"
  | "closing"
  | "closed"
  | "failed"
  | "killed"
  | "timed_out";

/** Execution mode of a session command. */
export type SessionCommandMode = "foreground" | "detached";

/** Lifecycle states for a command executed inside a session. */
export type SessionCommandStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "killed"
  | "timed_out"
  | "lost";

/** Stateless per-request BYOK headers for real-provider sessions. */
export interface SessionByokCredentials {
  daytonaApiKey?: string;
  blaxelApiKey?: string;
  blaxelWorkspace?: string;
  instaboxApiKey?: string;
  boxdApiKey?: string;
  boxdRegion?: string;
  luxorApiKey?: string;
  modalTokenId?: string;
  modalTokenSecret?: string;
  modalEnvironment?: string;
  vercelToken?: string;
  vercelTeamId?: string;
  vercelProjectId?: string;
  spritesToken?: string;
}

/** Persistent session record returned by `/v1/sessions` endpoints. */
export interface SessionInfo {
  _id: string;
  _creationTime: number;
  source: RunSource;
  visibility?: ResourceVisibility;
  size?: SandboxSize;
  /** Capabilities every routed Provider had to offer. */
  require?: Capability[];
  /** Custom Image the Session booted from, when one was requested. */
  image?: string;
  resources?: SandboxResources;
  status: SessionStatus;
  policyUsed: string;
  pinnedProvider: ProviderId | null;
  selectedProvider: ProviderId | null;
  isByok: boolean;
  sandboxRef: string | null;
  bootMs: number;
  costUsd: number;
  settledCostUsd: number | null;
  costSettled: boolean;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  ttlSeconds: number;
  ttlDeadlineAt: number;
  createdAt: number;
  readyAt: number | null;
  closedAt: number | null;
  /** Sorted names of non-secret environment variables set at boot. */
  envNames?: string[];
  /** Sorted names of secret environment variables set at boot (values never stored). */
  secretNames?: string[];
}

/** Command executed inside a stateful session. */
export interface SessionCommandInfo {
  _id: string;
  _creationTime: number;
  sessionId: string;
  commandNumber: number;
  mode: SessionCommandMode;
  command: string;
  runtime: Runtime;
  cwd?: string;
  status: SessionCommandStatus;
  remoteCommandRef: string | null;
  stdoutOffset: number;
  stderrOffset: number;
  exitCode: number | null;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  pollFailures: number;
  pollIntervalMs: number;
  startedAt: number;
  completedAt: number | null;
  /** Sorted names of non-secret environment variables applied to this command. */
  envNames?: string[];
  /** Sorted names of secret environment variables applied to this command (values never stored). */
  secretNames?: string[];
}

/** Ordered log entry for a session or command. */
export interface SessionLogEntry {
  _id: string;
  _creationTime: number;
  sessionId: string;
  commandId: string | null;
  seq: number;
  stream: LogStream;
  text: string;
  ts: number;
}

/** Detailed session state returned by `POST /v1/sessions` and `GET /v1/sessions/:id`. */
export interface SessionDetail {
  session: SessionInfo;
  commands: SessionCommandInfo[];
  logs: SessionLogEntry[];
  leases: SandboxLeaseInfo[];
  nextAfterSeq: number;
  deduplicated?: boolean;
}

/** Command detail and incremental log cursor returned by `GET /v1/sessions/:id/commands/:cmdId`. */
export interface SessionCommandDetail {
  command: SessionCommandInfo;
  logs: SessionLogEntry[];
  nextAfterSeq: number;
}

/** Foreground command result returned by `POST /v1/sessions/:id/exec`. */
export interface SessionExecResult {
  commandId: string;
  commandNumber: number;
  status: SessionCommandStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  failureClass: FailureClass | null;
  errorMessage: string | null;
}

/** Initial response from starting a detached command (`POST /v1/sessions/:id/commands`). */
export interface SessionCommandStarted {
  commandId: string;
  commandNumber: number;
  status: SessionCommandStatus;
  deduplicated: boolean;
}

/** Result returned by `POST /v1/sessions/:id/renew`. */
export interface SessionRenewResult {
  sessionId: string;
  ttlSeconds: number;
  ttlDeadlineAt: number;
  providerRenewed: boolean;
  note?: string;
}

/** Result returned by `POST /v1/sessions/:id/close` or `kill`. */
export interface SessionCloseResult {
  sessionId: string;
  status: SessionStatus;
  alreadyTerminal: boolean;
  costUsd: number;
  settledCostUsd: number | null;
  costSettled: boolean;
}

/** Result returned by `POST /v1/sessions/:id/commands/:cmdId/kill`. */
export interface SessionCommandKillResult {
  commandId: string;
  status: SessionCommandStatus;
  alreadyTerminal: boolean;
}

/** Result returned by `PUT /v1/sessions/:id/files` or `/archive`. */
export interface SessionUploadResult {
  ok: boolean;
  path: string;
  byteLength: number;
  filesCount?: number;
}

/** Options for session file and archive transfer operations. */
export interface SessionFileTransferOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Options for creating a stateful session. */
export interface SessionCreateOptions {
  provider?: ProviderId;
  policy?: RoutingStrategy;
  size?: SandboxSize;
  /** Pinned public OCI reference (explicit non-latest tag or @sha256 digest). */
  image?: string;
  /** Capabilities every routed Provider must offer. */
  require?: Capability[];
  ttlSeconds?: number;
  visibility?: ResourceVisibility;
  idempotencyKey?: string;
  byok?: SessionByokCredentials;
  /** Non-secret environment variables injected into the session at boot. */
  env?: Record<string, string>;
  /** Secret environment variables injected at boot; values are never persisted. */
  secrets?: Record<string, string>;
  /**
   * Recover session secrets from the guest for output redaction (default
   * true). Standalone mode only: Remote mode always recovers secrets
   * server-side in Convex actions, so this option has no effect there.
   */
  recoverSecrets?: boolean;
  signal?: AbortSignal;
}

/** Options for attaching to an existing session. */
export interface SessionAttachOptions {
  byok?: SessionByokCredentials;
  /**
   * Recover session secrets from the guest for output redaction (default
   * true). Standalone mode only: Remote mode always recovers secrets
   * server-side in Convex actions, so this option has no effect there.
   */
  recoverSecrets?: boolean;
  signal?: AbortSignal;
}

/** Options for executing a bounded foreground command (`<= 300s`). */
export interface SessionExecOptions {
  runtime?: Runtime;
  cwd?: string;
  timeoutSeconds?: number;
  /** Non-secret environment variables applied to this command only. */
  env?: Record<string, string>;
  /** Secret environment variables applied to this command only; values are never persisted. */
  secrets?: Record<string, string>;
  /**
   * Recover session secrets from the guest for output redaction (default
   * true). Standalone mode only: Remote mode always recovers secrets
   * server-side in Convex actions, so this option has no effect there.
   */
  recoverSecrets?: boolean;
  signal?: AbortSignal;
}

/** Options for launching a 1h+ detached background command. */
export interface SessionStartCommandOptions {
  runtime?: Runtime;
  cwd?: string;
  /** Non-secret environment variables applied to this command only. */
  env?: Record<string, string>;
  /** Secret environment variables applied to this command only; values are never persisted. */
  secrets?: Record<string, string>;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** Options for awaiting a detached command with incremental output streaming. */
export interface SessionCommandWaitOptions {
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  timeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/** File and archive transfer helpers bound to a session. */
export interface SessionFilesClient {
  write(
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
    opts?: SessionFileTransferOptions,
  ): Promise<SessionUploadResult>;
  read(path: string, opts?: SessionFileTransferOptions): Promise<Uint8Array>;
  readText(path: string, opts?: SessionFileTransferOptions): Promise<string>;
  uploadArchive(
    dir: string,
    tarGzBytes: Uint8Array | ArrayBuffer | Blob,
    opts?: SessionFileTransferOptions,
  ): Promise<SessionUploadResult>;
  downloadArchive(
    dir: string,
    opts?: SessionFileTransferOptions,
  ): Promise<Uint8Array>;
}

/** Bound handle to a detached background command inside a session. */
export interface SessionCommandHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly commandNumber: number;
  readonly status: SessionCommandStatus;
  readonly deduplicated: boolean;
  get(opts?: {
    afterSeq?: number;
    signal?: AbortSignal;
  }): Promise<SessionCommandDetail>;
  kill(opts?: { signal?: AbortSignal }): Promise<SessionCommandKillResult>;
  wait(opts?: SessionCommandWaitOptions): Promise<SessionCommandDetail>;
}

/** Bound stateful session handle supporting `await using` (`[Symbol.asyncDispose]()`). */
export interface SessionHandle {
  readonly id: string;
  readonly info: SessionInfo;
  refresh(opts?: {
    afterSeq?: number;
    signal?: AbortSignal;
  }): Promise<SessionDetail>;
  exec(command: string, opts?: SessionExecOptions): Promise<SessionExecResult>;
  startCommand(
    command: string,
    opts?: SessionStartCommandOptions,
  ): Promise<SessionCommandHandle>;
  getCommand(
    commandId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<SessionCommandDetail>;
  waitCommand(
    commandId: string,
    opts?: SessionCommandWaitOptions,
  ): Promise<SessionCommandDetail>;
  killCommand(
    commandId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<SessionCommandKillResult>;
  readonly files: SessionFilesClient;
  /** Request a headerless HTTPS preview for a port on a ready Session. */
  getPreviewUrl(port: number, opts?: PreviewUrlOptions): Promise<PreviewUrl>;
  renewTtl(
    ttlSeconds: number,
    opts?: { signal?: AbortSignal },
  ): Promise<SessionRenewResult>;
  close(opts?: { signal?: AbortSignal }): Promise<SessionCloseResult>;
  kill(opts?: { signal?: AbortSignal }): Promise<SessionCloseResult>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Namespace for managing persistent 1h+ stateful sessions. */
export interface SessionsNamespace {
  create(opts?: SessionCreateOptions): Promise<SessionHandle>;
  get(
    sessionId: string,
    opts?: {
      afterSeq?: number;
      byok?: SessionByokCredentials;
      signal?: AbortSignal;
    },
  ): Promise<SessionDetail>;
  attach(
    sessionId: string,
    opts?: SessionAttachOptions,
  ): Promise<SessionHandle>;
  list(opts?: { limit?: number; signal?: AbortSignal }): Promise<SessionInfo[]>;
  close(
    sessionId: string,
    opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
  ): Promise<SessionCloseResult>;
  kill(
    sessionId: string,
    opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
  ): Promise<SessionCloseResult>;
}
