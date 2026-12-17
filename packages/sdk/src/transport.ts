import { KubikError, parseErrorResponse, readResponseBody } from "./errors.ts";
import { DEFAULT_REQUEST_TIMEOUT_MS } from "./polling.ts";
import type { RemoteKubikClientOptions } from "./types.ts";

export { DEFAULT_REQUEST_TIMEOUT_MS };

const BINARY_TRANSFER_TIMEOUT_FLOOR_MS = 120_000;

/** Supported binary or text payloads for file and archive uploads. */
export type BinaryPayload = string | Uint8Array | ArrayBuffer | Blob;

/** Options for JSON requests sent over KubikTransport. */
export interface JsonRequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
}

/** Options for binary upload and download requests sent over KubikTransport. */
export interface BinaryRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
}

/** Internal HTTP transport seam hiding auth, URL normalization, timeouts, and error decoding. */
export interface KubikTransport {
  readonly defaultRequestTimeoutMs: number;
  requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts?: JsonRequestOptions,
  ): Promise<T>;
  uploadBinary<T>(
    path: string,
    data: BinaryPayload,
    opts?: BinaryRequestOptions,
  ): Promise<T>;
  downloadBinary(path: string, opts?: BinaryRequestOptions): Promise<Uint8Array>;
}

/** Appends an `afterSeq` query parameter when a cursor is provided. */
export function withAfterSeq(path: string, afterSeq?: number): string {
  return afterSeq !== undefined ? `${path}?afterSeq=${afterSeq}` : path;
}

function resolvePositiveTimeout(
  candidate: number | undefined,
  fallbackMs: number,
): number {
  return candidate !== undefined && Number.isFinite(candidate) && candidate > 0
    ? candidate
    : fallbackMs;
}

function normalizeKubikBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("KubikClientOptions.baseUrl must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("KubikClientOptions.baseUrl must not include credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "KubikClientOptions.baseUrl must not contain a query string or fragment",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopback)
  ) {
    throw new Error(
      "KubikClientOptions.baseUrl must use https:// (http:// is allowed only for loopback addresses)",
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

function toBinaryBody(data: BinaryPayload): NonNullable<RequestInit["body"]> {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Blob([new Uint8Array(data)]);
  }
  if (ArrayBuffer.isView(data)) {
    // Copy the typed-array slice so Blob construction never exposes bytes outside byteOffset..byteLength.
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return new Blob([copy]);
  }
  return data;
}

/** Creates a validated HTTP transport bound to a single Kubik origin and API key. */
export function createTransport(
  options: RemoteKubikClientOptions,
): KubikTransport {
  if (typeof options.baseUrl !== "string") {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  const baseUrl = normalizeKubikBaseUrl(options.baseUrl);

  if (typeof options.apiKey !== "string" || !options.apiKey.trim()) {
    throw new Error("KubikClientOptions.apiKey must be a non-empty string");
  }
  const apiKey = options.apiKey.trim();

  const customFetch = options.fetch;
  if (customFetch === undefined && typeof globalThis.fetch !== "function") {
    throw new Error(
      "No fetch implementation available. Provide options.fetch in environments without global fetch.",
    );
  }
  // Wrap globalThis.fetch so edge/browser runtimes keep the global receiver binding.
  const fetchFn: typeof globalThis.fetch = customFetch
    ? customFetch
    : (input, init) => globalThis.fetch(input, init);

  const defaultRequestTimeoutMs = resolvePositiveTimeout(
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const binaryTimeoutMs = Math.max(
    defaultRequestTimeoutMs,
    BINARY_TRANSFER_TIMEOUT_FLOOR_MS,
  );

  async function send(req: {
    method: "GET" | "POST" | "PUT";
    path: string;
    headers?: Record<string, string>;
    body?: NonNullable<RequestInit["body"]>;
    timeoutMs: number;
    timeoutMessage: string;
  }): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(req.headers ?? {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, req.timeoutMs);

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${req.path}`, {
        method: req.method,
        headers,
        // Disallow redirects so Bearer and BYOK headers never leak across hops.
        redirect: "error",
        signal: controller.signal,
        ...(req.body !== undefined ? { body: req.body } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new KubikError(504, "timeout", req.timeoutMessage, true);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return response;
  }

  return {
    defaultRequestTimeoutMs,

    async requestJson<T>(
      method: "GET" | "POST",
      path: string,
      opts?: JsonRequestOptions,
    ): Promise<T> {
      const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
      let serializedBody: string | undefined;
      if (opts?.body !== undefined) {
        headers["Content-Type"] = "application/json";
        serializedBody = JSON.stringify(opts.body);
      }
      const idempotencyKey = opts?.idempotencyKey?.trim();
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }

      const response = await send({
        method,
        path,
        headers,
        body: serializedBody,
        timeoutMs: resolvePositiveTimeout(
          opts?.timeoutMs,
          defaultRequestTimeoutMs,
        ),
        timeoutMessage: "Kubik HTTP request timed out",
      });
      return (await readResponseBody(response)) as T;
    },

    async uploadBinary<T>(
      path: string,
      data: BinaryPayload,
      opts?: BinaryRequestOptions,
    ): Promise<T> {
      const response = await send({
        method: "PUT",
        path,
        headers: opts?.headers,
        body: toBinaryBody(data),
        timeoutMs: resolvePositiveTimeout(opts?.timeoutMs, binaryTimeoutMs),
        timeoutMessage: "Kubik file upload timed out",
      });
      return (await readResponseBody(response)) as T;
    },

    async downloadBinary(
      path: string,
      opts?: BinaryRequestOptions,
    ): Promise<Uint8Array> {
      const response = await send({
        method: "GET",
        path,
        headers: opts?.headers,
        timeoutMs: resolvePositiveTimeout(opts?.timeoutMs, binaryTimeoutMs),
        timeoutMessage: "Kubik file download timed out",
      });
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}
