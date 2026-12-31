import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildInstaboxClientFromSdk,
  classifyInstaboxError,
  type InstaboxCreateMachinePayload,
} from "./instabox.js";

const API_KEY = "instabox_rest_test_credential_0123456789";
const API_URL = "https://api.instabox.sh";
/** Deadline the REST client gives one request. */
const REQUEST_TIMEOUT_MS = 30_000;

/** What the stubbed `fetch` answers with: a response, or a promise of one. */
type FetchResponder = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Response | Promise<Response>;

const PAYLOAD: InstaboxCreateMachinePayload = {
  name: "kubik-run-1",
  templateId: "agent-browser",
  vault: false,
  secrets: [],
  envSecrets: [],
  deleteAfterSeconds: 120,
  archiveSeconds: 120,
  metadata: {},
};

/** A client whose REST calls reach a fake `fetch` in place of the global one. */
function clientOverFetch(respond: FetchResponder) {
  const fetchMock = vi.fn<FetchResponder>(respond);
  vi.stubGlobal("fetch", fetchMock);
  const sandbox: Parameters<typeof buildInstaboxClientFromSdk>[0] = {
    connect: vi.fn(),
    create: vi.fn(),
    kill: vi.fn(),
    getUsage: vi.fn(),
  };
  return {
    client: buildInstaboxClientFromSdk(sandbox, API_KEY, API_URL),
    fetchMock,
  };
}

/** The error a call rejected with, whatever its type. */
async function rejection(pending: Promise<unknown>): Promise<unknown> {
  return await pending.then(
    () => {
      throw new Error("Expected the call to fail");
    },
    (caught: unknown) => caught,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("InstaBox REST errors", () => {
  it("scrubs the API key that an error body echoes back", async () => {
    const { client, fetchMock } = clientOverFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: `rejected ${API_KEY}`,
              message: `key ${API_KEY} is not valid`,
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        ),
    );
    const echoed = await rejection(client.createMachine(PAYLOAD));
    expect(echoed).toMatchObject({
      name: "InstaboxAuthError",
      status: 401,
      code: "rejected [REDACTED]",
      message: "key [REDACTED] is not valid",
    });
    expect(
      `${(echoed as Error).message}\n${(echoed as Error).stack}`,
    ).not.toContain(API_KEY);

    // The key itself still reaches the API, on the pinned origin only.
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${API_URL}/v1/machines`);
    expect(init?.headers).toMatchObject({ "X-API-Key": API_KEY });
    expect(init?.redirect).toBe("error");
  });

  it("scrubs the API key from the error a connection threw", async () => {
    const { client } = clientOverFetch(() => {
      throw new TypeError(`connect failed for ${API_KEY}`, {
        cause: new Error(`for ${API_KEY}`),
      });
    });
    const dropped = await rejection(client.createMachine(PAYLOAD));
    expect(dropped).toBeInstanceOf(Error);
    expect(dropped).toMatchObject({
      name: "TypeError",
      message: "connect failed for [REDACTED]",
    });
    // Nothing else of the original error is carried over, so its cause, which
    // holds the key as well, stays behind with it.
    expect((dropped as Error).cause).toBeUndefined();
    expect(String((dropped as Error).stack)).not.toContain(API_KEY);
  });

  it("reports an expired deadline as an error named for the timeout", async () => {
    vi.useFakeTimers();
    try {
      const { client } = clientOverFetch(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal!.reason as Error),
              { once: true },
            );
          }),
      );
      const pending = rejection(client.createMachine(PAYLOAD));
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
      const timedOut = await pending;
      expect(timedOut).toMatchObject({
        name: "TimeoutError",
        message: "Request timed out",
      });
      expect(classifyInstaboxError(timedOut)).toMatchObject({
        providerId: "instabox",
        failureClass: "infra",
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
