import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderAdapterError, type ProviderId } from "./adapter.js";
import {
  REST_ERROR_BODY_MAX_BYTES,
  abortable,
  composeAbortSignal,
  createRestClient,
  parseRetryAfterMs,
  readBoundedBytes,
  type RestClientConfig,
  type RestClientFetch,
  type RestClientRetry,
} from "./restClient.js";

const ORIGIN = "https://api.example.test";
const key = "rest-test-secret-value-0123456789";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A fetch that never answers on its own and rejects once its signal aborts. */
const hang: RestClientFetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init.signal.addEventListener(
      "abort",
      () => reject(init.signal.reason as Error),
      { once: true },
    );
  });

function reply(body: string, init?: ResponseInit): Response {
  return new Response(body, init);
}

/**
 * A response streamed chunk by chunk. `open` leaves the stream unfinished so
 * the body stalls, and `headers` are sent as given, `Content-Length` included.
 */
function streamed(
  chunks: Array<Uint8Array>,
  options: {
    cancel?: () => void;
    headers?: HeadersInit;
    open?: boolean;
    pull?: () => void;
    status?: number;
  } = {},
): Response {
  const queue = [...chunks];
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        options.pull?.();
        const next = queue.shift();
        if (next) controller.enqueue(next);
        else if (!options.open) controller.close();
      },
      cancel: options.cancel,
    }),
    { status: options.status, headers: options.headers },
  );
}

/** A client whose deadline leaves room for the waits its retries ask for. */
function retryClient(
  retry: RestClientRetry | undefined,
  extra: Partial<RestClientConfig> = {},
) {
  return makeClient({ timeoutMs: 120_000, ...extra }, retry);
}

function classify(
  failure: Parameters<RestClientConfig["classifyError"]>[0],
): Error {
  const infra = failure.status >= 500 || failure.status === 429;
  return new ProviderAdapterError(
    "smolmachines",
    infra ? "infra" : "setup",
    `HTTP ${failure.status} ${failure.bodyText}`.trim(),
    failure.status,
  );
}

function makeClient(
  extra: Partial<RestClientConfig> = {},
  retry?: RestClientRetry,
) {
  const fetcher = vi.fn<RestClientFetch>();
  const client = createRestClient({
    providerId: "smolmachines" satisfies ProviderId,
    origin: ORIGIN,
    fetcher,
    headers: () => ({ Authorization: `Bearer ${key}` }),
    timeoutMs: 1_000,
    maxBodyBytes: 64,
    secrets: [key],
    classifyError: classify,
    retry,
    ...extra,
  });
  return { client, fetcher };
}

/** Runs `run` with the `any()` method of `AbortSignal` removed, as on Node 20.0 to 20.2. */
async function withoutAbortSignalAny(run: () => Promise<void>) {
  const holder = AbortSignal as unknown as { any?: unknown };
  const original = holder.any;
  holder.any = undefined;
  try {
    await run();
  } finally {
    holder.any = original;
  }
}

describe("restClient origin pinning", () => {
  it.each([
    ["a protocol-relative path", "//evil.example/x"],
    ["an absolute cross-origin URL", "https://evil.example/x"],
    ["a stack of slashes", "////evil.example/x"],
    ["a backslash that the URL parser reads as a slash", "/\\evil.example/x"],
    ["a scheme downgrade", "http://api.example.test/x"],
    [
      "user info in front of another host",
      "https://api.example.test@evil.example/x",
    ],
    [
      "a host that merely starts like the origin",
      "//api.example.test.evil.example/x",
    ],
  ])("refuses %s before any request is sent", async (_name, path) => {
    const { client, fetcher } = makeClient();
    await expect(client.text({ path })).rejects.toMatchObject({
      name: "ProviderAdapterError",
      providerId: "smolmachines",
      failureClass: "setup",
      status: 400,
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("refuses an origin that is not an https origin, embedded credentials included", () => {
    for (const origin of [
      "api.example.test",
      "ftp://api.example.test",
      "not a url",
      "http://api.example.test",
      "https://key:secret@api.example.test",
    ]) {
      expect(() => makeClient({ origin })).toThrow(ProviderAdapterError);
      expect(() => makeClient({ origin })).toThrow("Invalid API origin");
    }
  });

  it("sends every request to the pinned origin", async () => {
    const { client, fetcher } = makeClient();
    fetcher.mockResolvedValue(reply("ok"));
    await expect(
      client.text({ path: "/v1/machines?page=2#frag" }),
    ).resolves.toBe("ok");
    expect(fetcher.mock.calls[0][0]).toBe(ORIGIN + "/v1/machines?page=2#frag");
  });
});

describe("restClient request shape", () => {
  it("sets redirect: error on every request, retries included", async () => {
    const { client, fetcher } = makeClient(
      {},
      { maxAttempts: 2, statuses: [503] },
    );
    fetcher
      .mockResolvedValueOnce(reply("busy", { status: 503 }))
      .mockResolvedValue(reply("ok"));
    await client.text({ path: "/a" });
    await client.text({ path: "/b", method: "POST", json: { a: 1 } });
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [, init] of fetcher.mock.calls) {
      expect(init.redirect).toBe("error");
    }
  });

  it("merges configured and request headers and labels each body", async () => {
    const { client, fetcher } = makeClient();
    fetcher.mockResolvedValue(reply("ok"));
    await client.text({ path: "/none", headers: { "X-Trace": "1" } });
    await client.text({
      path: "/json",
      method: "POST",
      json: { a: 1 },
      headers: { authorization: "Bearer other" },
    });
    await client.bytes({
      path: "/bytes",
      method: "PUT",
      bytes: new Uint8Array([1, 2, 3]),
      headers: { "Content-Type": "application/custom" },
    });
    const [, noBody] = fetcher.mock.calls[0];
    expect(noBody).toEqual({
      method: "GET",
      headers: { Authorization: `Bearer ${key}`, "X-Trace": "1" },
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    const [, json] = fetcher.mock.calls[1];
    // A request header replaces a configured one of the same name, whatever its case.
    expect(json).toEqual({
      method: "POST",
      headers: {
        authorization: "Bearer other",
        "Content-Type": "application/json",
      },
      body: '{"a":1}',
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    const [, bytes] = fetcher.mock.calls[2];
    expect(bytes).toEqual({
      method: "PUT",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/custom",
        "Content-Length": "3",
      },
      body: new Uint8Array([1, 2, 3]),
      redirect: "error",
      signal: expect.any(AbortSignal),
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      ORIGIN + "/none",
      ORIGIN + "/json",
      ORIGIN + "/bytes",
    ]);
    await expect(
      client.text({ path: "/both", json: {}, bytes: new Uint8Array(1) }),
    ).rejects.toThrow(TypeError);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("reads a 2xx body as text, bytes and JSON", async () => {
    const { client, fetcher } = makeClient();
    fetcher.mockImplementation(() => reply('{"a":1}'));
    await expect(client.json<{ a: number }>({ path: "/j" })).resolves.toEqual({
      a: 1,
    });
    await expect(client.text({ path: "/t" })).resolves.toBe('{"a":1}');
    await expect(client.bytes({ path: "/b" })).resolves.toEqual(
      encoder.encode('{"a":1}'),
    );
  });

  it("passes formData as the body and leaves its Content-Type to fetch", async () => {
    const { client, fetcher } = makeClient();
    fetcher.mockResolvedValue(reply("ok"));
    const formData = new FormData();
    formData.append("name", "kubik");
    formData.append("file", new Blob([encoder.encode("abc")]), "note.txt");
    await client.text({ path: "/form", method: "POST", formData });
    await client.text({
      path: "/labelled",
      method: "POST",
      formData,
      headers: { "Content-Type": "multipart/form-data; boundary=kubik" },
    });
    const [, plain] = fetcher.mock.calls[0];
    expect(plain.method).toBe("POST");
    expect(plain.redirect).toBe("error");
    expect(plain.signal).toBeInstanceOf(AbortSignal);
    // No Content-Type is added: fetch labels the encoding it chooses.
    expect(plain.headers).toEqual({ Authorization: `Bearer ${key}` });
    // The same form object reaches fetch, which encodes it.
    expect(plain.body).toBe(formData);
    // A Content-Type the caller set is kept as it is.
    const [, labelled] = fetcher.mock.calls[1];
    expect(labelled.headers).toEqual({
      Authorization: `Bearer ${key}`,
      "Content-Type": "multipart/form-data; boundary=kubik",
    });
    expect(labelled.body).toBe(formData);

    for (const other of [{ json: { a: 1 } }, { bytes: new Uint8Array(1) }]) {
      await expect(
        client.text({ path: "/both", method: "POST", formData, ...other }),
      ).rejects.toThrow(TypeError);
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("composeAbortSignal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("follows a caller signal without the any() method of AbortSignal", () =>
    withoutAbortSignalAny(async () => {
      const caller = new AbortController();
      const composed = composeAbortSignal(1_000, caller.signal);
      expect(composed.signal.aborted).toBe(false);
      const reason = new Error("caller stopped");
      caller.abort(reason);
      expect(composed.signal.aborted).toBe(true);
      expect(composed.signal.reason).toBe(reason);
      // A caller abort is never reported as a timeout.
      expect(composed.timedOut()).toBe(false);
    }));

  it("never calls the any() method of AbortSignal", async () => {
    const holder = AbortSignal as unknown as { any?: unknown };
    const any =
      typeof holder.any === "function"
        ? vi
            .spyOn(AbortSignal, "any")
            .mockImplementation(() => new AbortController().signal)
        : undefined;
    try {
      await withoutAbortSignalAny(async () => {
        const { client, fetcher } = makeClient();
        fetcher.mockImplementation(hang);
        const controller = new AbortController();
        const outcome = client
          .text({ path: "/x", signal: controller.signal, timeoutMs: 10 })
          .then(
            () => "resolved",
            () => "rejected",
          );
        await vi.advanceTimersByTimeAsync(10);
        expect(await outcome).toBe("rejected");
      });
      expect(any).not.toHaveBeenCalled();
    } finally {
      any?.mockRestore();
    }
  });

  it("ends the request at the deadline and reports a timeout", async () => {
    const composed = composeAbortSignal(1_000);
    await vi.advanceTimersByTimeAsync(999);
    expect(composed.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(composed.signal.aborted).toBe(true);
    expect(composed.timedOut()).toBe(true);
    expect(composed.signal.reason).toMatchObject({ name: "TimeoutError" });
  });

  it("detaches the caller listener on dispose, so a reused signal never gathers listeners", () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const composed = Array.from({ length: 25 }, () =>
      composeAbortSignal(1_000, caller.signal),
    );
    expect(add).toHaveBeenCalledTimes(25);
    expect(add).toHaveBeenCalledWith("abort", expect.any(Function), {
      once: true,
    });
    for (const signal of composed) {
      signal.dispose();
      signal.dispose();
    }
    expect(remove).toHaveBeenCalledTimes(25);
    expect(
      remove.mock.calls.every(
        ([type, listener]) =>
          type === "abort" &&
          typeof listener === "function" &&
          add.mock.calls.some(([, added]) => added === listener),
      ),
    ).toBe(true);
    caller.abort();
    expect(composed.every((signal) => !signal.signal.aborted)).toBe(true);
  });

  it("detaches once per request from a caller signal that spans many requests", async () => {
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const { client, fetcher } = makeClient();
    fetcher.mockImplementation(() => reply("ok"));
    for (let request = 0; request < 12; request += 1) {
      await expect(
        client.text({ path: "/x", signal: caller.signal }),
      ).resolves.toBe("ok");
    }
    expect(remove).toHaveBeenCalledTimes(12);
  });

  it("clears the deadline on dispose", async () => {
    const composed = composeAbortSignal(1_000);
    composed.dispose();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(composed.signal.aborted).toBe(false);
    expect(composed.timedOut()).toBe(false);
  });

  it("composes several caller signals", () => {
    const first = new AbortController();
    const second = new AbortController();
    const composed = composeAbortSignal(1_000, first.signal, second.signal);
    const reason = new Error("second stopped");
    second.abort(reason);
    expect(composed.signal.aborted).toBe(true);
    expect(composed.signal.reason).toBe(reason);
    expect(composed.timedOut()).toBe(false);
  });

  it("follows a caller that already aborted and listens to nothing", () => {
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    caller.abort();
    const composed = composeAbortSignal(1_000, caller.signal);
    expect(composed.signal.aborted).toBe(true);
    expect(composed.signal.reason).toBe(caller.signal.reason);
    expect(composed.timedOut()).toBe(false);
    composed.dispose();
    expect(add).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });

  it("sets no deadline for Infinity", async () => {
    const composed = composeAbortSignal(Number.POSITIVE_INFINITY);
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(composed.signal.aborted).toBe(false);
  });
});

describe("abortable", () => {
  it("resolves with the pending value and detaches its listener", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const onAbortError = vi.fn(() => new Error("aborted"));
    await expect(
      abortable(Promise.resolve(42), controller.signal, onAbortError),
    ).resolves.toBe(42);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(onAbortError).not.toHaveBeenCalled();
  });

  it("rejects with the caller's error on abort and detaches its listener", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = abortable(
      new Promise<number>(() => {}),
      controller.signal,
      () => new Error("aborted"),
    );
    controller.abort();
    await expect(pending).rejects.toThrow("aborted");
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("rejects at once for a signal that already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const onAbortError = vi.fn(() => new Error("aborted"));
    await expect(
      abortable(new Promise<number>(() => {}), controller.signal, onAbortError),
    ).rejects.toThrow("aborted");
    expect(onAbortError).toHaveBeenCalledTimes(1);
  });

  it("never leaves a throwing or rejecting late observer unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

      // An observer that throws while observing the late value.
      let settleThrow!: (value: number) => void;
      const pendingThrow = new Promise<number>((resolve) => {
        settleThrow = resolve;
      });
      const controllerA = new AbortController();
      const thrown = abortable(
        pendingThrow,
        controllerA.signal,
        () => new Error("aborted"),
        () => {
          throw new Error("late observer threw");
        },
      );
      controllerA.abort();
      await expect(thrown).rejects.toThrow("aborted");
      settleThrow(42);
      await flush();

      // An observer that answers with a rejected promise.
      let settleReject!: (value: number) => void;
      const pendingReject = new Promise<number>((resolve) => {
        settleReject = resolve;
      });
      const controllerB = new AbortController();
      const rejected = abortable(
        pendingReject,
        controllerB.signal,
        () => new Error("aborted"),
        // A mis-typed observer answering with a rejected promise: the
        // helper still must not leave it unhandled.
        // eslint-disable-next-line @typescript-eslint/no-misused-promises
        () => Promise.reject(new Error("late observer rejected")),
      );
      controllerB.abort();
      await expect(rejected).rejects.toThrow("aborted");
      settleReject(42);
      await flush();

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("passes a rejection of the pending promise through", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    await expect(
      abortable(
        Promise.reject(new TypeError("dropped")),
        controller.signal,
        () => new Error("aborted"),
      ),
    ).rejects.toThrow("dropped");
    expect(remove).toHaveBeenCalledTimes(1);
  });
});

describe("readBoundedBytes", () => {
  it("reads a body within the limit across chunks", async () => {
    const response = streamed([
      encoder.encode("hel"),
      encoder.encode("lo "),
      encoder.encode("world"),
    ]);
    await expect(
      readBoundedBytes(response, 11, () => new Error("too large")),
    ).resolves.toEqual(encoder.encode("hello world"));
  });

  it("rejects an oversized Content-Length before reading a byte", async () => {
    const pull = vi.fn();
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream<Uint8Array>({ pull, cancel }),
      { headers: { "Content-Length": "100" } },
    );
    const tooLarge = new Error("too large");
    await expect(readBoundedBytes(response, 99, () => tooLarge)).rejects.toBe(
      tooLarge,
    );
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  const unreadableLengths: Array<[string, HeadersInit, string]> = [
    ["malformed", { "Content-Length": "invalid" }, "invalid"],
    [
      "sent twice",
      [
        ["Content-Length", "5"],
        ["Content-Length", "100"],
      ],
      "5, 100",
    ],
  ];

  it.each(unreadableLengths)(
    "reads and counts a body with a Content-Length that is %s",
    async (_shape, headers, seen) => {
      const response = streamed(
        [encoder.encode("hello"), encoder.encode(" world")],
        { headers },
      );
      // The response carries the unreadable value the client has to live with.
      expect(response.headers.get("Content-Length")).toBe(seen);
      await expect(
        readBoundedBytes(response, 11, () => new Error("too large")),
      ).resolves.toEqual(encoder.encode("hello world"));
    },
  );

  it("cancels a chunked body that crosses the limit without a Content-Length", async () => {
    const cancel = vi.fn();
    const response = streamed(
      [encoder.encode("1234"), encoder.encode("5678901")],
      { cancel },
    );
    expect(response.headers.has("Content-Length")).toBe(false);
    const tooLarge = new Error("too large");
    await expect(readBoundedBytes(response, 10, () => tooLarge)).rejects.toBe(
      tooLarge,
    );
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("accepts a body exactly at the limit", async () => {
    const response = streamed([
      encoder.encode("12345"),
      encoder.encode("67890"),
    ]);
    await expect(
      readBoundedBytes(response, 10, () => new Error("too large")),
    ).resolves.toEqual(encoder.encode("1234567890"));
  });

  it("cancels a stalled body when its signal aborts", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const response = streamed([encoder.encode("ab")], {
      cancel,
      pull: () => controller.abort(new Error("caller stopped")),
    });
    await expect(
      readBoundedBytes(
        response,
        10,
        () => new Error("too large"),
        controller.signal,
      ),
    ).rejects.toThrow("caller stopped");
    expect(cancel).toHaveBeenCalledTimes(1);
  });
});

describe("parseRetryAfterMs", () => {
  it("reads a number of seconds", () => {
    expect(parseRetryAfterMs("2", 0)).toBe(2_000);
    expect(parseRetryAfterMs(" 0 ", 3)).toBe(0);
  });

  it("reads an HTTP date and never waits for a date in the past", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.parse("2026-12-31T00:00:00.000Z"));
      expect(parseRetryAfterMs("Thu, 31 Dec 2026 00:00:05 GMT", 0)).toBe(5_000);
      expect(parseRetryAfterMs("Thu, 31 Dec 2025 00:00:00 GMT", 0)).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to a doubling wait without a readable header", () => {
    expect(parseRetryAfterMs(null, 0)).toBe(200);
    expect(parseRetryAfterMs(undefined, 2)).toBe(800);
    expect(parseRetryAfterMs("soon", 1)).toBe(400);
    expect(parseRetryAfterMs("1.5", 1)).toBe(400);
  });
});

describe("restClient failures", () => {
  it("hands a non-2xx response to classifyError and throws its error as is", async () => {
    const classifyError = vi.fn(classify);
    const { client, fetcher } = makeClient({ classifyError });
    fetcher.mockResolvedValueOnce(
      reply('{"code":"busy"}', {
        status: 429,
        statusText: "Too Many Requests",
        headers: {
          "Retry-After": "1",
          "Content-Type": "application/json",
        },
      }),
    );
    const error = await client.text({ path: "/x" }).then(
      () => {
        throw new Error("Expected the request to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error).toMatchObject({ status: 429, failureClass: "infra" });
    expect(classifyError).toHaveBeenCalledTimes(1);
    const [failure] = classifyError.mock.calls[0];
    expect(failure).toMatchObject({
      status: 429,
      statusText: "Too Many Requests",
      bodyText: '{"code":"busy"}',
      parsed: { code: "busy" },
    });
    expect(failure.headers.get("Retry-After")).toBe("1");
  });

  it("passes an unreadable error body on as text", async () => {
    const classifyError = vi.fn(classify);
    const { client, fetcher } = makeClient({ classifyError });
    fetcher.mockResolvedValueOnce(reply("gateway down", { status: 502 }));
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 502,
      failureClass: "infra",
      message: "HTTP 502 gateway down",
    });
    expect(classifyError.mock.calls[0][0].parsed).toBeUndefined();
  });

  it("caps an oversized error body and still reports the status", async () => {
    const classifyError = vi.fn(classify);
    const { client, fetcher } = makeClient({ classifyError });
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(
      streamed([encoder.encode("x".repeat(REST_ERROR_BODY_MAX_BYTES * 2))], {
        cancel,
        open: true,
        status: 503,
      }),
    );
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 503,
      failureClass: "infra",
    });
    const [failure] = classifyError.mock.calls[0];
    expect(failure.bodyText).toHaveLength(REST_ERROR_BODY_MAX_BYTES);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("rejects with the caller's own abort reason when the caller aborts in flight", async () => {
    const controller = new AbortController();
    const onNetworkError = vi.fn();
    const { client, fetcher } = makeClient({ onNetworkError });
    fetcher.mockImplementation(hang);
    const pending = client.text({ path: "/x", signal: controller.signal });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    expect(onNetworkError).not.toHaveBeenCalled();
  });

  it("sends nothing for a caller that already aborted", async () => {
    const { client, fetcher } = makeClient();
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.text({ path: "/x", signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("fails a request that outlives its deadline with a 504 infra error", async () => {
    vi.useFakeTimers();
    try {
      const { client, fetcher } = makeClient();
      fetcher.mockImplementation(hang);
      const pending = expect(
        client.text({ path: "/x", timeoutMs: 500 }),
      ).rejects.toMatchObject({
        name: "ProviderAdapterError",
        failureClass: "infra",
        status: 504,
        message: "Request timed out",
      });
      await vi.advanceTimersByTimeAsync(499);
      expect(fetcher.mock.calls[0][1].signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(fetcher.mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing when the deadline is already over", async () => {
    const headers = vi.fn(() => ({ Authorization: `Bearer ${key}` }));
    const { client, fetcher } = makeClient({ headers });
    await expect(
      client.text({ path: "/x", timeoutMs: 0 }),
    ).rejects.toMatchObject({
      name: "ProviderAdapterError",
      failureClass: "infra",
      status: 504,
      message: "Request timed out",
    });
    // No header is built and no request leaves: there was no time to send one.
    expect(headers).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();

    // A Provider is told the deadline ended the request, as for any timeout.
    const onNetworkError = vi.fn(() => new Error("mapped"));
    const hooked = makeClient({ onNetworkError });
    await expect(
      hooked.client.text({ path: "/x", timeoutMs: 0 }),
    ).rejects.toThrow("mapped");
    expect(onNetworkError).toHaveBeenCalledWith(
      expect.objectContaining({ name: "TimeoutError" }),
      true,
    );
    expect(hooked.fetcher).not.toHaveBeenCalled();
  });

  it("applies the same deadline to a body that stalls after its headers", async () => {
    vi.useFakeTimers();
    try {
      const { client, fetcher } = makeClient();
      fetcher.mockResolvedValue(
        streamed([encoder.encode("ab")], { open: true }),
      );
      const pending = expect(
        client.text({ path: "/x", timeoutMs: 200 }),
      ).rejects.toMatchObject({ status: 504, message: "Request timed out" });
      await vi.advanceTimersByTimeAsync(200);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells onNetworkError whether the deadline ended the request", async () => {
    vi.useFakeTimers();
    try {
      const onNetworkError = vi.fn(
        () => new ProviderAdapterError("smolmachines", "infra", "mapped"),
      );
      const { client, fetcher } = makeClient({ onNetworkError });
      fetcher.mockRejectedValueOnce(new TypeError("socket hang up"));
      await expect(client.text({ path: "/dropped" })).rejects.toMatchObject({
        message: "mapped",
      });
      expect(onNetworkError).toHaveBeenLastCalledWith(
        expect.objectContaining({ message: "socket hang up" }),
        false,
      );
      fetcher.mockImplementation(hang);
      const timedOut = expect(
        client.text({ path: "/stalled", timeoutMs: 100 }),
      ).rejects.toMatchObject({ message: "mapped" });
      await vi.advanceTimersByTimeAsync(100);
      await timedOut;
      expect(onNetworkError).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: "TimeoutError" }),
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("redacts configured secrets by exact value in default network errors", async () => {
    const { client, fetcher } = makeClient();
    fetcher.mockRejectedValueOnce(
      new TypeError(`connect failed for ${key}`, {
        cause: { code: "ECONNREFUSED" },
      }),
    );
    const error = await client.text({ path: "/x" }).then(
      () => {
        throw new Error("Expected the request to fail");
      },
      (caught: unknown) => caught as Error,
    );
    expect(error).toMatchObject({
      name: "ProviderAdapterError",
      providerId: "smolmachines",
      failureClass: "infra",
      status: 502,
    });
    expect(error.message).toBe("Request failed: connect failed for [REDACTED]");
    expect(`${error.message}\n${error.stack}`).not.toContain(key);
  });

  it("fails a 2xx body past the byte limit and hands the limit to onBodyLimitError", async () => {
    const { client, fetcher } = makeClient();
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(
      streamed([encoder.encode("x".repeat(65))], { cancel, open: true }),
    );
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      name: "ProviderAdapterError",
      failureClass: "infra",
      status: 502,
      message: "Response exceeded the 64 byte limit",
    });
    expect(cancel).toHaveBeenCalledTimes(1);

    const onBodyLimitError = vi.fn(
      (maxBytes: number) => new Error(`limit ${maxBytes}`),
    );
    const limited = makeClient({ onBodyLimitError });
    const cancelUnread = vi.fn();
    limited.fetcher.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.enqueue(new Uint8Array(200)),
          cancel: cancelUnread,
        }),
        { headers: { "Content-Length": "200" } },
      ),
    );
    await expect(
      limited.client.bytes({ path: "/y", maxBodyBytes: 150 }),
    ).rejects.toThrow("limit 150");
    expect(onBodyLimitError).toHaveBeenCalledWith(150);
    // A declared length past the limit cancels the body without reading it.
    expect(cancelUnread).toHaveBeenCalledTimes(1);
  });

  it("counts the bytes of a 2xx body whose Content-Length is not one number", async () => {
    const { client, fetcher } = makeClient();
    const within = streamed(
      [encoder.encode("hello"), encoder.encode(" world")],
      {
        headers: { "Content-Length": "invalid" },
      },
    );
    expect(within.headers.get("Content-Length")).toBe("invalid");
    fetcher.mockResolvedValueOnce(within);
    await expect(client.text({ path: "/within" })).resolves.toBe("hello world");

    const cancel = vi.fn();
    const over = streamed([encoder.encode("x".repeat(65))], {
      cancel,
      headers: { "Content-Length": "100, 100" },
      open: true,
    });
    expect(over.headers.get("Content-Length")).toBe("100, 100");
    fetcher.mockResolvedValueOnce(over);
    // The declared length is no evidence, so the limit comes from the bytes.
    await expect(client.text({ path: "/over" })).rejects.toMatchObject({
      name: "ProviderAdapterError",
      failureClass: "infra",
      status: 502,
      message: "Response exceeded the 64 byte limit",
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("fails an empty or malformed 2xx body read as JSON", async () => {
    const { client, fetcher } = makeClient();
    fetcher
      .mockResolvedValueOnce(reply("not json"))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(client.json({ path: "/a" })).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "Response body is not valid JSON",
    });
    await expect(client.json({ path: "/b" })).rejects.toMatchObject({
      status: 502,
    });
  });

  it("refuses to redirect even when the transport answers with a redirect", async () => {
    const { client, fetcher } = makeClient(
      {},
      { maxAttempts: 3, statuses: [503] },
    );
    fetcher.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { Location: "https://elsewhere.invalid/x" },
      }),
    );
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 307,
      failureClass: "setup",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reports a failing header builder as is, without sending or retrying", async () => {
    const failure = new Error("token refresh failed");
    const { client, fetcher } = retryClient(
      { maxAttempts: 3, statuses: [503] },
      {
        headers: () => {
          throw failure;
        },
      },
    );
    await expect(client.text({ path: "/x" })).rejects.toBe(failure);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("restClient requestRaw", () => {
  it("resolves only with a 2xx response and keeps its deadline running until dispose", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const remove = vi.spyOn(controller.signal, "removeEventListener");
      const { client, fetcher } = makeClient();
      fetcher.mockResolvedValueOnce(reply("busy", { status: 503 }));
      await expect(
        client.requestRaw({ path: "/x", signal: controller.signal }),
      ).rejects.toMatchObject({ status: 503 });
      expect(remove).toHaveBeenCalledTimes(1);

      const response = streamed([encoder.encode("hel"), encoder.encode("lo")]);
      fetcher.mockResolvedValueOnce(response);
      const raw = await client.requestRaw({
        path: "/stream",
        signal: controller.signal,
        timeoutMs: 500,
      });
      expect(raw.response).toBe(response);
      expect(raw.signal.aborted).toBe(false);
      expect(raw.timedOut()).toBe(false);
      // The caller owns the deadline and the listener until it disposes.
      expect(remove).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(499);
      expect(raw.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(raw.signal.aborted).toBe(true);
      expect(raw.timedOut()).toBe(true);
      raw.dispose();
      expect(remove).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a streamed body under the same deadline, then releases everything", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const { client, fetcher } = makeClient();
    fetcher.mockResolvedValue(
      streamed([encoder.encode("a"), encoder.encode("b")]),
    );
    const raw = await client.requestRaw({
      path: "/stream",
      signal: controller.signal,
    });
    const bytes = await readBoundedBytes(
      raw.response,
      10,
      () => new Error("too large"),
      raw.signal,
    );
    expect(decoder.decode(bytes)).toBe("ab");
    raw.dispose();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(raw.signal.aborted).toBe(false);
  });

  it("releases the caller listener once a buffered read settles", async () => {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const { client, fetcher } = makeClient();
    fetcher.mockResolvedValue(reply("ok"));
    await client.text({ path: "/ok", signal: controller.signal });
    expect(remove).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(reply("no", { status: 500 }));
    await expect(
      client.text({ path: "/no", signal: controller.signal }),
    ).rejects.toMatchObject({ status: 500 });
    expect(remove).toHaveBeenCalledTimes(2);
  });
});

describe("restClient retry", () => {
  const retry: RestClientRetry = {
    maxAttempts: 3,
    statuses: [429, 502, 503, 504],
  };
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits for a numeric Retry-After before sending the request again", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher
      .mockResolvedValueOnce(
        reply("", { status: 429, headers: { "Retry-After": "2" } }),
      )
      .mockResolvedValueOnce(reply("ok"));
    const pending = client.text({ path: "/x" });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("waits for an HTTP-date Retry-After", async () => {
    vi.setSystemTime(Date.parse("2026-12-31T00:00:00.000Z"));
    const { client, fetcher } = retryClient(retry);
    fetcher
      .mockResolvedValueOnce(
        reply("", {
          status: 429,
          headers: { "Retry-After": "Thu, 31 Dec 2026 00:00:03 GMT" },
        }),
      )
      .mockResolvedValueOnce(reply("ok"));
    const pending = client.text({ path: "/x" });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("doubles the wait when Retry-After is missing", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher
      .mockResolvedValueOnce(reply("", { status: 503 }))
      .mockResolvedValueOnce(reply("", { status: 503 }))
      .mockResolvedValueOnce(reply("ok"));
    const pending = client.text({ path: "/x" });
    await vi.advanceTimersByTimeAsync(199);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(399);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("stops at maxAttempts and reports the last response", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockImplementation(() =>
      reply("busy", { status: 503, headers: { "Retry-After": "0" } }),
    );
    const rejected = expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 503,
      failureClass: "infra",
      message: "HTTP 503 busy",
    });
    await vi.runAllTimersAsync();
    await rejected;
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("stops waiting at once when the caller aborts during a backoff", async () => {
    const controller = new AbortController();
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(
      reply("", { status: 429, headers: { "Retry-After": "60" } }),
    );
    const pending = client.text({ path: "/x", signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    controller.abort();
    await rejected;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("never retries a status the caller did not list", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(reply("no", { status: 404 }));
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 404,
      failureClass: "setup",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("retries a safe method on a listed status and a POST only when marked idempotent", async () => {
    const busy = () =>
      reply("busy", { status: 503, headers: { "Retry-After": "0" } });
    const { client, fetcher } = retryClient(retry);
    // One reply per expected attempt; an extra attempt has no reply and fails.
    const scripted = [busy(), reply("ok"), busy(), busy(), reply("ok")];
    const bodies: unknown[] = [];
    fetcher.mockImplementation(async (_url, init) => {
      bodies.push(init.body);
      return scripted[bodies.length - 1];
    });
    const first = client.text({ path: "/get" });
    await vi.runAllTimersAsync();
    await first;
    expect(fetcher).toHaveBeenCalledTimes(2);
    const refused = expect(
      client.text({ path: "/post", method: "POST", json: { a: 1 } }),
    ).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await refused;
    expect(fetcher).toHaveBeenCalledTimes(3);
    const replayed = client.text({
      path: "/post",
      method: "POST",
      json: { a: 1 },
      idempotent: true,
    });
    await vi.runAllTimersAsync();
    await replayed;
    expect(fetcher).toHaveBeenCalledTimes(5);
    // A retry sends exactly the body the first attempt sent.
    expect(bodies).toEqual([
      undefined,
      undefined,
      '{"a":1}',
      '{"a":1}',
      '{"a":1}',
    ]);
  });

  it("resends only a method in retry.methods after a dropped connection", async () => {
    const { client, fetcher } = retryClient({
      maxAttempts: 3,
      statuses: [],
      methods: ["GET"],
    });
    const dropped = new TypeError("socket hang up");
    fetcher.mockRejectedValue(dropped);
    const resent = expect(client.text({ path: "/get" })).rejects.toMatchObject({
      status: 502,
    });
    await vi.runAllTimersAsync();
    await resent;
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher
      .mockRejectedValueOnce(dropped)
      .mockRejectedValueOnce(dropped)
      .mockRejectedValueOnce(dropped);
    const notResent = expect(
      client.text({
        path: "/post",
        method: "POST",
        json: {},
        idempotent: true,
      }),
    ).rejects.toMatchObject({ status: 502 });
    await vi.runAllTimersAsync();
    await notResent;
    expect(fetcher).toHaveBeenCalledTimes(4);
    const putNotResent = expect(
      client.text({ path: "/put", method: "PUT", json: {} }),
    ).rejects.toMatchObject({ status: 502 });
    await vi.runAllTimersAsync();
    await putNotResent;
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it("does not resend a request whose response arrived but whose body failed", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.error(new TypeError("stream reset"));
          },
        }),
      ),
    );
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 502,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("does not resend when retryNetworkErrors is false", async () => {
    const { client, fetcher } = retryClient({
      maxAttempts: 3,
      statuses: [503],
      retryNetworkErrors: false,
    });
    fetcher.mockRejectedValue(new TypeError("socket hang up"));
    await expect(client.text({ path: "/x" })).rejects.toMatchObject({
      status: 502,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("sends a request once when the request opts out of retries", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(
      reply("busy", { status: 503, headers: { "Retry-After": "0" } }),
    );
    await expect(
      client.text({ path: "/x", retry: false }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("gives up when the wait would end at or past the deadline", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(
      reply("busy", { status: 429, headers: { "Retry-After": "5" } }),
    );
    await expect(
      client.text({ path: "/x", timeoutMs: 1_000 }),
    ).rejects.toMatchObject({ status: 429 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps one deadline across retries", async () => {
    const { client, fetcher } = retryClient(retry);
    const signals: AbortSignal[] = [];
    fetcher.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(
            () =>
              resolve(
                reply("", { status: 503, headers: { "Retry-After": "0" } }),
              ),
            600,
          );
        }),
    );
    fetcher.mockImplementation((url, init) => {
      signals.push(init.signal);
      return hang(url, init);
    });
    const pending = expect(
      client.text({ path: "/x", timeoutMs: 1_000 }),
    ).rejects.toMatchObject({ status: 504 });
    await vi.advanceTimersByTimeAsync(999);
    // The second attempt started at 600 ms and ends with the first
    // attempt's deadline, not 1,000 ms after it began.
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(signals[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("caps one wait at maxDelayMs", async () => {
    const { client, fetcher } = retryClient({ ...retry, maxDelayMs: 500 });
    fetcher
      .mockResolvedValueOnce(
        reply("", { status: 429, headers: { "Retry-After": "30" } }),
      )
      .mockResolvedValueOnce(reply("ok"));
    const pending = client.text({ path: "/x", timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("lets retryOn replace the status list", async () => {
    const retryOn = vi.fn(
      (decision: { status: number; parsed: unknown; replayable: boolean }) =>
        decision.status === 418 &&
        (decision.parsed as { again?: boolean }).again === true,
    );
    const { client, fetcher } = retryClient({
      maxAttempts: 2,
      statuses: [],
      retryOn,
    });
    fetcher
      .mockResolvedValueOnce(
        reply('{"again":true}', {
          status: 418,
          headers: { "Retry-After": "0" },
        }),
      )
      .mockResolvedValueOnce(reply("ok"));
    const retried = client.text({ path: "/x" });
    await vi.runAllTimersAsync();
    await expect(retried).resolves.toBe("ok");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(retryOn).toHaveBeenCalledTimes(1);
    expect(retryOn.mock.calls[0][0]).toMatchObject({
      status: 418,
      replayable: true,
    });
  });

  it("reports a caller abort with a reason that is not an Error as an Error", async () => {
    const controller = new AbortController();
    const { client, fetcher } = retryClient(retry);
    fetcher.mockRejectedValue(new TypeError("socket hang up"));
    // The abort lands in the backoff that follows a dropped connection, which
    // waits inside the catch block that has no abort handling of its own.
    const rejected = expect(
      client.text({ path: "/x", signal: controller.signal }),
    ).rejects.toMatchObject({
      name: "ProviderAdapterError",
      providerId: "smolmachines",
      failureClass: "infra",
      status: 499,
      message: "Request aborted",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    controller.abort("stop");
    await rejected;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("sends nothing more when a backoff ends after the deadline", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockRejectedValue(new TypeError("socket hang up"));
    // The wall clock moves on while the backoff timer still waits, as it does
    // when the event loop is blocked, so the wait ends after the deadline.
    const now = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
    try {
      const rejected = expect(
        client.text({ path: "/x", timeoutMs: 1_000 }),
      ).rejects.toMatchObject({ status: 504, message: "Request timed out" });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      skew = 1_000;
      await vi.advanceTimersByTimeAsync(200);
      await rejected;
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("never sends again a request its own deadline ended, whatever the wall clock says", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockImplementation(hang);
    // The deadline timer fires on time while the wall clock has fallen behind
    // it, so the time left by the clock alone would still allow a resend.
    const now = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + skew);
    try {
      const rejected = expect(
        client.text({ path: "/x", timeoutMs: 1_000 }),
      ).rejects.toMatchObject({ status: 504, message: "Request timed out" });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      skew = -900;
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      await vi.runAllTimersAsync();
      expect(fetcher).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("sends a request once when the caller marks a listed method not idempotent", async () => {
    const { client, fetcher } = retryClient(retry);
    fetcher.mockResolvedValue(
      reply("busy", { status: 503, headers: { "Retry-After": "0" } }),
    );
    await expect(
      client.text({ path: "/once", idempotent: false }),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // Without the mark the same method is sent again after the same status.
    const retried = expect(
      client.text({ path: "/again" }),
    ).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await retried;
    expect(fetcher).toHaveBeenCalledTimes(1 + retry.maxAttempts);

    // A Provider's own rule is told the request cannot be replayed.
    const retryOn = vi.fn((_decision: { replayable: boolean }) => false);
    const seen = retryClient({ maxAttempts: 2, statuses: [], retryOn });
    seen.fetcher.mockResolvedValue(reply("busy", { status: 503 }));
    const refused = expect(
      seen.client.text({ path: "/rule", idempotent: false }),
    ).rejects.toMatchObject({ status: 503 });
    await vi.runAllTimersAsync();
    await refused;
    expect(retryOn.mock.calls[0][0]).toMatchObject({ replayable: false });
  });
});
