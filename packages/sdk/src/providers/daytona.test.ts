// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createDaytonaAdapter, type DaytonaSandboxLike } from "./daytona.js";

afterEach(() => vi.useRealTimers());

it.each(["abort", "deadline", "rejection"] as const)(
  "reports Daytona failed-create cleanup after %s",
  async (cause) => {
    vi.useFakeTimers();
    const reports: Promise<unknown>[] = [];
    const controller = new AbortController();
    const remove = vi.fn(async () => {});
    const list = vi.fn((): AsyncIterable<DaytonaSandboxLike> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true, value: undefined }),
      }),
    }));
    let resolveCreate!: (sandbox: DaytonaSandboxLike) => void;
    const adapter = createDaytonaAdapter(
      async () => ({
        create: () =>
          cause === "rejection"
            ? Promise.reject(
                Object.assign(new Error("unauthorized"), { statusCode: 401 }),
              )
            : new Promise<DaytonaSandboxLike>((resolve) => {
                resolveCreate = resolve;
              }),
        list,
        get: vi.fn(),
      }),
      {},
    );
    const creation = adapter.create(
      {
        runId: "run-daytona",
        attemptNumber: 1,
        timeoutSeconds: 30,
        createTimeoutMs: cause === "deadline" ? 10 : undefined,
        signal: controller.signal,
        trackPendingCleanup: (report) => reports.push(report),
      },
      { daytonaApiKey: "daytona-test-key" },
    );
    const outcome = creation.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (cause === "abort") controller.abort();
    if (cause === "deadline") await vi.advanceTimersByTimeAsync(10);
    expect(reports).toHaveLength(1);
    await expect(outcome).resolves.toMatchObject({
      status: { abort: 499, deadline: 504, rejection: 401 }[cause],
    });
    if (cause !== "rejection") {
      resolveCreate({
        id: "returned-sandbox",
        process: { executeCommand: async () => ({ exitCode: 0, result: "" }) },
        fs: { downloadFile: async () => "" },
        delete: remove,
      });
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        deleted: 1,
      });
      expect(remove).toHaveBeenCalledOnce();
      expect(list).not.toHaveBeenCalled();
    } else {
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        lookupAttempts: 1,
      });
    }
  },
);
