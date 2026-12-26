/// <reference types="node" />
import {
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  ProviderAdapterError,
  type ProviderCredentials,
  type SandboxCreateSpec,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import {
  DOCKER_PROVIDER_DESCRIPTOR,
  isProviderConfiguredWithEnv,
} from "./catalog.js";
import { wrapWithProcessGroup } from "./daytona.js";
import { dockerGuestOperations, killGroupScript } from "./dockerGuest.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";

export { DOCKER_PROVIDER_DESCRIPTOR };

type DockerBody = AsyncIterable<Uint8Array> | Iterable<Uint8Array> | Uint8Array;
type DockerRequest = {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: object;
  signal: AbortSignal;
};

export interface DockerTransport {
  request(
    request: DockerRequest,
  ): Promise<{ status: number; body: DockerBody }>;
}

/** Local containers share the host kernel. Only trusted operators should configure the daemon. */
export interface DockerProviderOptions {
  socketPath?: string;
  host?: string;
  defaultImage?: string;
  networkMode?: string;
  tlsCa?: string;
  tlsCert?: string;
  tlsKey?: string;
  transport?: DockerTransport;
}

type DockerEndpoint =
  | { socketPath: string }
  | { protocol: "https:" | "http:"; hostname: string; port: number };

export function parseDockerHost(
  host?: string,
  platform: string = process.platform,
): DockerEndpoint {
  const value = host?.trim();
  if (!value) {
    return {
      socketPath:
        platform === "win32"
          ? "\\\\.\\pipe\\docker_engine"
          : "/var/run/docker.sock",
    };
  }
  if (value.startsWith("unix:///"))
    return { socketPath: value.slice("unix://".length) };
  if (/^npipe:\/\/\/\/\.\/pipe\/[^/]+$/.test(value)) {
    return { socketPath: value.slice("npipe://".length).replaceAll("/", "\\") };
  }
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    // Do not echo a possibly sensitive endpoint.
  }
  if (
    !url ||
    !["http:", "https:", "tcp:"].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== "/")
  ) {
    throw new ProviderAdapterError(
      "docker",
      "setup",
      "Invalid Docker host",
      400,
    );
  }
  const secure = url.protocol === "https:";
  return {
    protocol: secure ? "https:" : "http:",
    hostname: url.hostname.replace(/^\[|\]$/g, ""),
    port: Number(
      url.port || (secure ? 443 : url.protocol === "tcp:" ? 2375 : 80),
    ),
  };
}

function nodeTransport(
  endpoint: DockerEndpoint,
  opts: DockerProviderOptions,
): DockerTransport {
  return {
    async request({ method, path, body, signal }) {
      const secure = "protocol" in endpoint && endpoint.protocol === "https:";
      const http = secure
        ? await import("node:https")
        : await import("node:http");
      const data = body === undefined ? undefined : JSON.stringify(body);
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            ...endpoint,
            method,
            path,
            signal,
            agent: false,
            ...(secure
              ? { ca: opts.tlsCa, cert: opts.tlsCert, key: opts.tlsKey }
              : {}),
            headers: data
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": Buffer.byteLength(data),
                }
              : {},
          },
          (res) => resolve({ status: res.statusCode ?? 502, body: res }),
        );
        req.on("error", reject);
        req.end(data);
      });
    },
  };
}

function infra(message: string, status = 502) {
  return new ProviderAdapterError("docker", "infra", message, status);
}

// Cover the whole operation including response streams, even for a transport
// that does not itself reject promptly on abort.
async function bounded<T>(
  ms: number,
  parent: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
  command = false,
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  const timer = setTimeout(abort, ms);
  parent?.addEventListener("abort", abort, { once: true });
  try {
    if (parent?.aborted || ms <= 0) abort();
    signal.throwIfAborted();
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener(
        "abort",
        () => reject(new Error("Docker request cancelled")),
        {
          once: true,
        },
      );
    });
    return await Promise.race([work(signal), cancelled]);
  } catch (error) {
    if (signal.aborted) {
      if (command)
        throw new ProviderAdapterError(
          "docker",
          "command",
          "Docker command timed out or was aborted",
          408,
        );
      throw parent?.aborted
        ? infra("Docker request cancelled", 499)
        : infra("Docker request timed out", 504);
    }
    if (error instanceof ProviderAdapterError) throw error;
    throw infra("Docker Engine unavailable or returned an invalid response");
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener("abort", abort);
  }
}

function chunks(body: DockerBody) {
  return body instanceof Uint8Array ? [body] : body;
}

/** Decode non-TTY Docker frames without assuming that packets, frames or UTF-8 characters align. */
export async function demuxDockerStream(
  body: DockerBody,
  opts: Pick<SessionExecOptions, "onStdout" | "onStderr"> = {},
): Promise<{ stdout: string; stderr: string }> {
  const header = new Uint8Array(8);
  const decoders = {
    stdout: new TextDecoder("utf-8", { ignoreBOM: true }),
    stderr: new TextDecoder("utf-8", { ignoreBOM: true }),
  };
  const result = { stdout: "", stderr: "" };
  let stream: keyof typeof result = "stdout";
  let used = 0;
  let remaining = 0;
  function emit(key: keyof typeof result, text: string) {
    if (!text) return;
    result[key] += text;
    (key === "stdout" ? opts.onStdout : opts.onStderr)?.(text);
  }
  for await (const chunk of chunks(body)) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!remaining) {
        const count = Math.min(8 - used, chunk.length - offset);
        header.set(chunk.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used < 8) continue;
        if (
          (header[0] !== 1 && header[0] !== 2) ||
          header[1] ||
          header[2] ||
          header[3]
        ) {
          throw infra("Invalid Docker stream header");
        }
        stream = header[0] === 1 ? "stdout" : "stderr";
        remaining = new DataView(header.buffer).getUint32(4);
        used = 0;
      }
      const size = Math.min(remaining, chunk.length - offset);
      emit(
        stream,
        decoders[stream].decode(chunk.subarray(offset, offset + size), {
          stream: true,
        }),
      );
      remaining -= size;
      offset += size;
    }
  }
  if (used || remaining) throw infra("Incomplete Docker stream frame");
  emit("stdout", decoders.stdout.decode());
  emit("stderr", decoders.stderr.decode());
  return result;
}

async function readText(body: DockerBody): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of chunks(body)) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > 8 * 1024 * 1024)
      throw infra("Oversized Docker Engine response");
  }
  return text + decoder.decode();
}

function engineError(status: number, message: string) {
  const resource =
    /quota|capacity|resource|memory|cpu|no space|timeout|timed out|connection (refused|reset)|too many requests|network is unreachable|dial tcp|service unavailable|internal server error/i.test(
      message,
    );
  const image =
    /manifest unknown|manifest.*not found|no matching manifest|invalid reference|pull access denied|unauthorized|no such image/i.test(
      message,
    );
  if (!resource && (image || [400, 401, 403, 404, 422].includes(status))) {
    return new ProviderAdapterError(
      "docker",
      "setup",
      "Docker rejected the image or container configuration",
      status,
    );
  }
  return infra("Docker Engine request failed", status);
}

function request(
  transport: DockerTransport,
  req: DockerRequest,
): Promise<DockerBody>;
function request(
  transport: DockerTransport,
  req: DockerRequest,
  allowMissing: true,
): Promise<DockerBody | null>;
async function request(
  transport: DockerTransport,
  req: DockerRequest,
  allowMissing = false,
) {
  req.signal.throwIfAborted();
  const { status, body } = await transport.request(req);
  if (status >= 200 && status < 300) return body;
  const text = await readText(body);
  if (allowMissing && status === 404) return null;
  throw engineError(status, text);
}

async function ensureImage(
  transport: DockerTransport,
  image: string,
  signal: AbortSignal,
) {
  const ref = encodeURIComponent(image);
  const found = await request(
    transport,
    { method: "GET", path: `/images/${ref}/json`, signal },
    true,
  );
  if (found !== null) {
    await readText(found);
    return;
  }
  const pull = await request(transport, {
    method: "POST",
    path: `/images/create?fromImage=${ref}`,
    signal,
  });
  // Docker can report a failed pull in a progress record after HTTP 200.
  const progress = await readText(pull);
  for (const line of progress.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.error || event.errorDetail) {
      throw engineError(422, event.errorDetail?.message ?? event.error);
    }
  }
}

function requiredId(text: string): string {
  const id = JSON.parse(text).Id;
  if (typeof id !== "string" || !id)
    throw infra("Docker Engine did not return an ID");
  return id;
}

async function remove(transport: DockerTransport, id: string) {
  await bounded(5000, undefined, async (signal) => {
    const body = await request(
      transport,
      {
        method: "DELETE",
        path: `/containers/${encodeURIComponent(id)}?force=true&v=true`,
        signal,
      },
      true,
    );
    if (body) await readText(body);
  });
}

async function recover(transport: DockerTransport, nonce: string, id?: string) {
  const filters = encodeURIComponent(
    JSON.stringify({ label: [`kubik.create-nonce=${nonce}`] }),
  );
  for (const delay of [0, 500, 1000]) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      if (id) return await remove(transport, id);
      const matches: { Id: string; Labels: Record<string, string> }[] =
        await bounded(5000, undefined, async (signal) => {
          const body = await request(transport, {
            method: "GET",
            path: `/containers/json?all=true&filters=${filters}`,
            signal,
          });
          return JSON.parse(await readText(body));
        });
      const orphans = matches.filter(
        (row) => row.Id && row.Labels?.["kubik.create-nonce"] === nonce,
      );
      if (orphans.length) {
        await Promise.all(orphans.map((row) => remove(transport, row.Id)));
        return;
      }
    } catch {
      // Retry a delayed create or transient daemon failure without masking the create error.
    }
  }
}

async function usage() {
  return { costUsd: 0, exact: true };
}

function sessionHandle(
  transport: DockerTransport,
  id: string,
): SessionSandboxHandle {
  const container = `/containers/${encodeURIComponent(id)}`;

  async function execute(
    script: string,
    opts: SessionExecOptions,
    signal: AbortSignal,
  ) {
    const started = Date.now();
    const created = await request(transport, {
      method: "POST",
      path: `${container}/exec`,
      signal,
      body: {
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: ["sh", "-c", script],
        ...(opts.cwd?.trim()
          ? { WorkingDir: assertSafeSandboxPath(opts.cwd) }
          : {}),
      },
    });
    const exec = `/exec/${encodeURIComponent(requiredId(await readText(created)))}`;
    const stream = await request(transport, {
      method: "POST",
      path: `${exec}/start`,
      signal,
      body: { Detach: false, Tty: false },
    });
    const output = await demuxDockerStream(stream, opts);
    // The stream may close just before the daemon publishes the exit code.
    for (;;) {
      const inspection = await request(transport, {
        method: "GET",
        path: `${exec}/json`,
        signal,
      });
      const info = JSON.parse(await readText(inspection));
      if (!info.Running) {
        if (!Number.isInteger(info.ExitCode))
          throw infra("Missing Docker exec exit code");
        return {
          ...output,
          exitCode: info.ExitCode as number,
          durationMs: Math.max(1, Date.now() - started),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  async function guest(script: string, timeoutSeconds = 15) {
    const result = await bounded(timeoutSeconds * 1000, undefined, (signal) =>
      execute(script, { timeoutSeconds }, signal),
    );
    if (result.exitCode !== 0) throw infra("Docker guest command failed");
    return result;
  }

  return {
    nativeId: id,
    async exec(command, opts) {
      const file = `/tmp/.kubik-pgid-${crypto.randomUUID()}`;
      const wrapped = wrapWithProcessGroup(
        `exec bash -c ${shellQuote(command)}`,
        file,
        // Non-TTY sh forks a child without job control and waits to remove the PID file.
        true,
      );
      try {
        return await bounded(
          opts.timeoutSeconds * 1000,
          opts.signal,
          (signal) => execute(wrapped, opts, signal),
          true,
        );
      } catch (error) {
        await guest(killGroupScript(file), 5).catch(() => {});
        throw error;
      }
    },
    ...dockerGuestOperations(guest),
    async renewTtl() {
      return {
        providerRenewed: false,
        note: "Local Docker container lifetime is managed by Kubik's Session TTL reaper",
      };
    },
    getUsageSummary: usage,
    kill: () => remove(transport, id),
  };
}

const images = {
  bash: "debian:bookworm-slim",
  python: "python:3.12-slim",
  node: "node:22-slim",
};

export function createDockerAdapter(
  options: DockerProviderOptions = {},
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  const configured = (creds?: ProviderCredentials) =>
    isProviderConfiguredWithEnv("docker", creds, env);

  function connect(creds?: ProviderCredentials) {
    if (!configured(creds)) {
      throw new ProviderAdapterError(
        "docker",
        "setup",
        "Local Docker is disabled",
        403,
      );
    }
    if (options.transport) return options.transport;
    const endpoint = options.socketPath
      ? { socketPath: options.socketPath }
      : parseDockerHost(
          options.host ??
            creds?.dockerHost ??
            (creds?.byokOnly ? undefined : env.DOCKER_HOST),
        );
    return nodeTransport(endpoint, options);
  }

  async function create(
    spec: SandboxCreateSpec | SessionCreateSpec,
    creds?: ProviderCredentials,
  ) {
    const transport = connect(creds);
    const session = "sessionId" in spec;
    const image =
      (session && spec.image) ||
      options.defaultImage ||
      creds?.dockerDefaultImage ||
      (!creds?.byokOnly && env.KUBIK_DOCKER_IMAGE?.trim()) ||
      images[session ? "bash" : (spec.runtime ?? "bash")];
    const nonce = crypto.randomUUID();
    const size = spec.size ?? DOCKER_PROVIDER_DESCRIPTOR.sizeTable.default;
    const memory = size.memoryGb * 1024 ** 3;
    let creating = false;
    let id: string | undefined;
    try {
      return await bounded(
        spec.createTimeoutMs ?? IMAGE_SESSION_CREATE_DEADLINE_MS,
        spec.signal,
        async (signal) => {
          await ensureImage(transport, image, signal);
          signal.throwIfAborted();
          creating = true;
          const body = await request(transport, {
            method: "POST",
            path: "/containers/create",
            signal,
            body: {
              Image: image,
              Entrypoint: [""],
              WorkingDir: "/workspace",
              Cmd: [
                "sh",
                "-c",
                "mkdir -p /workspace && while :; do sleep 3600; done",
              ],
              Labels: {
                "kubik.managed": "true",
                "kubik.create-nonce": nonce,
                ...(session
                  ? { "kubik.session-id": spec.sessionId }
                  : { "kubik.run-id": spec.runId }),
              },
              HostConfig: {
                CapDrop: ["ALL"],
                SecurityOpt: ["no-new-privileges:true"],
                PidsLimit: 256,
                Binds: [],
                NanoCpus: size.vcpu * 1e9,
                Memory: memory,
                MemorySwap: memory,
                ...(options.networkMode
                  ? { NetworkMode: options.networkMode }
                  : {}),
              },
            },
          });
          id = requiredId(await readText(body));
          // A transport can resolve even after the nonce sweep has finished.
          if (signal.aborted) {
            await remove(transport, id).catch(() => {});
            signal.throwIfAborted();
          }
          const started = await request(transport, {
            method: "POST",
            path: `/containers/${encodeURIComponent(id)}/start`,
            signal,
          });
          await readText(started);
          signal.throwIfAborted();
          return sessionHandle(transport, id);
        },
      );
    } catch (error) {
      if (creating) void recover(transport, nonce, id);
      throw error;
    }
  }

  return {
    descriptor: DOCKER_PROVIDER_DESCRIPTOR,
    configured,
    create,
    createSessionSandbox: create,
    async connectSessionSandbox(id, creds) {
      return sessionHandle(connect(creds), id);
    },
    async killByRef(id, creds) {
      await remove(connect(creds), id);
    },
    getUsageByRef: usage,
  };
}
