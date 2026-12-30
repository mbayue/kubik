// @vitest-environment node
import {
  SANDBOX_SIZES,
  type PlanOptions,
  type RaceDetail,
  type RaceOptions,
  type RoutePreviewOptions,
  type RunOptions,
} from "@kubik-dev/sdk";
import { createRemoteKubikClient } from "@kubik-dev/sdk/remote";
import { describe, expect, it } from "vitest";
import { CHARACTER_LIMIT } from "./constants.js";
import {
  connectTestClient,
  makeMockKubikClient,
  makeProviderInfo,
  makeRunDetail,
  makeSessionDetail,
} from "./testHelpers.js";

describe("kubik-mcp server (tools, runs, races)", () => {
  it("registers all 20 tools with annotations, validates strict schemas, and serves Providers & Route Preview", async () => {
    const seenPreviews: RoutePreviewOptions[] = [];
    const mock = makeMockKubikClient({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona", name: "Daytona" }),
        makeProviderInfo({ providerId: "blaxel", name: "Blaxel" }),
        makeProviderInfo({
          providerId: "instabox",
          name: "InstaBox",
          hourlyUsd: 0.034,
          inCooldown: true,
          cooldownUntil: 1_700_000_060_000,
        }),
        makeProviderInfo({ providerId: "boxd", name: "Boxd" }),
        makeProviderInfo({ providerId: "docker" }),
      ],
      routePreview: async (opts) => {
        seenPreviews.push(opts ?? {});
        return {
          providerId: "daytona",
          providerName: "Daytona",
          strategy: opts?.policy ?? "fastest",
          ...(opts?.size ? { size: opts.size } : {}),
          resources: opts?.size
            ? { vcpu: 4, memoryGb: 8 }
            : { vcpu: 1, memoryGb: 1 },
          estimatedCostUsd: 0.0005,
          expectedBootMs: 420,
          expectedTotalMs: 505,
          quickFallbackMs: null,
          candidates: [
            {
              providerId: "daytona",
              providerName: "Daytona",
              estimatedCostUsd: 0.0005,
              expectedBootMs: 420,
              expectedTotalMs: 505,
              resources: opts?.size
                ? { vcpu: 4, memoryGb: 8 }
                : { vcpu: 1, memoryGb: 1 },
            },
          ],
          reason: "Lowest rolling median boot + exec",
        };
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "kubik_close_session",
        "kubik_create_race",
        "kubik_create_run",
        "kubik_create_session",
        "kubik_exec_session",
        "kubik_get_race",
        "kubik_get_run",
        "kubik_get_session",
        "kubik_get_session_command",
        "kubik_get_session_preview",
        "kubik_kill_run",
        "kubik_kill_session_command",
        "kubik_list_providers",
        "kubik_list_sessions",
        "kubik_plan",
        "kubik_read_session_file",
        "kubik_renew_session_ttl",
        "kubik_route_preview",
        "kubik_start_session_command",
        "kubik_write_session_file",
      ]);

      const listTool = tools.find((t) => t.name === "kubik_list_providers")!;
      expect(listTool.annotations?.readOnlyHint).toBe(true);
      const closeTool = tools.find((t) => t.name === "kubik_close_session")!;
      expect(closeTool.annotations?.destructiveHint).toBe(true);

      // Check both pinned Providers and Race lanes in the published tool schemas.
      for (const toolName of [
        "kubik_create_run",
        "kubik_create_race",
        "kubik_create_session",
        "kubik_route_preview",
        "kubik_plan",
      ]) {
        const schema = tools.find((t) => t.name === toolName)!.inputSchema as {
          properties?: Record<
            string,
            { enum?: string[]; items?: { enum?: string[] } }
          >;
        };
        expect(schema.properties?.size?.enum).toEqual([...SANDBOX_SIZES]);
        if (toolName !== "kubik_create_race") {
          expect(schema.properties?.provider?.enum).toContain("docker");
        }
        if (toolName === "kubik_create_race" || toolName === "kubik_plan") {
          expect(schema.properties?.providers?.items?.enum).toContain("docker");
        }
      }

      // Session TTL description states real default maximum 14400
      const createSessionSchema = tools.find(
        (t) => t.name === "kubik_create_session",
      )!.inputSchema as {
        properties?: Record<string, { description?: string }>;
      };
      expect(
        createSessionSchema.properties?.ttl_seconds?.description,
      ).toContain("14400");

      // Session env and secrets exist on create, foreground exec, and detached start
      for (const toolName of [
        "kubik_create_session",
        "kubik_exec_session",
        "kubik_start_session_command",
      ]) {
        const schema = tools.find((t) => t.name === toolName)!.inputSchema as {
          properties?: Record<
            string,
            {
              type?: string;
              additionalProperties?: unknown;
              description?: string;
            }
          >;
        };
        for (const field of ["env", "secrets"] as const) {
          const property = schema.properties?.[field];
          expect(property).toBeDefined();
          expect(property?.type).toBe("object");
          expect(property?.additionalProperties).toEqual({ type: "string" });
          expect(property?.description).toMatch(/never persisted/);
        }
      }

      // Markdown default (no structuredContent) shows each Provider's sizes and prices
      const mdRes = await client.callTool({
        name: "kubik_list_providers",
        arguments: {},
      });
      expect(mdRes.isError).not.toBe(true);
      expect(mdRes.structuredContent).toBeUndefined();
      const mdText = (mdRes.content[0] as { text: string }).text;
      expect(mdText).toContain("InstaBox");
      expect(mdText).toContain("local container (not a VM)");
      const listed = await client.callTool({
        name: "kubik_list_providers",
        arguments: { response_format: "json" },
      });
      expect(listed.structuredContent).toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({
            providerId: "docker",
            kind: "local",
            hourlyUsd: 0,
          }),
        ]),
      });
      expect(mdText).toContain("small: 2/4 @ $0.1656/hr");
      expect(mdText).toContain("large: 4/8 @ $0.3312/hr");
      expect(mdText).toContain("small: 1/2 @ $0.0828/hr");
      expect(mdText).toContain("xlarge: 8/32 @ $0.8240/hr");

      // JSON mode (returns structuredContent + matching text) forwards size when provided and omits when absent
      const jsonRes = await client.callTool({
        name: "kubik_route_preview",
        arguments: {
          policy: "cheapest",
          expected_seconds: 120,
          response_format: "json",
        },
      });
      expect(jsonRes.isError).not.toBe(true);
      expect(jsonRes.structuredContent).toMatchObject({
        providerId: "daytona",
        strategy: "cheapest",
      });
      expect(JSON.parse((jsonRes.content[0] as { text: string }).text)).toEqual(
        jsonRes.structuredContent,
      );
      expect("size" in seenPreviews[0]).toBe(false);

      const sizedPreview = await client.callTool({
        name: "kubik_route_preview",
        arguments: {
          policy: "cheapest",
          size: "large",
          expected_seconds: 120,
          response_format: "json",
        },
      });
      expect(sizedPreview.isError).not.toBe(true);
      expect(sizedPreview.structuredContent).toMatchObject({
        size: "large",
        resources: { vcpu: 4, memoryGb: 8 },
      });
      expect(seenPreviews[1].size).toBe("large");

      // Invalid size rejected by Zod enum
      const badPreviewSize = await client.callTool({
        name: "kubik_route_preview",
        arguments: { size: "giant" },
      });
      expect(badPreviewSize.isError).toBe(true);

      // Unknown parameter rejected by strictObject
      const strictReject = await client.callTool({
        name: "kubik_list_providers",
        arguments: { unexpected_flag: true },
      });
      expect(strictReject.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("serves kubik_plan and forwards require on runs, races and sessions", async () => {
    const seenPlans: PlanOptions[] = [];
    const seenRuns: RunOptions[] = [];
    const seenRaces: RaceOptions[] = [];
    const seenSessions: Array<{ require?: string[] }> = [];
    const mock = makeMockKubikClient({
      plan: async (opts) => {
        seenPlans.push(opts ?? {});
        return {
          ok: false,
          reason: "capabilities_unsupported",
          message: "No configured providers support required capabilities: gpu",
          kind: opts?.kind ?? "run",
          strategy: "fastest",
          placement: null,
          fallbacks: [],
          estimatedCostUsd: 0,
          quickFallbackMs: null,
          walk: [
            {
              providerId: "blaxel",
              providerName: "Blaxel",
              verdict: "skipped",
              reason: "capabilities_unsupported",
            },
            {
              providerId: "smolmachines",
              providerName: "Smol Machines",
              verdict: "skipped",
              reason: "sessions_unsupported",
            },
          ],
        };
      },
      run: async (opts) => {
        seenRuns.push(opts);
        return { runId: "run_req", status: "queued", deduplicated: false };
      },
      race: async (opts) => {
        seenRaces.push(opts);
        return { raceId: "race_req", runIds: [], deduplicated: false };
      },
      sessionCreate: async (opts) => {
        seenSessions.push({ require: opts?.require });
        return makeSessionDetail();
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const { tools } = await client.listTools();
      const planTool = tools.find((t) => t.name === "kubik_plan")!;
      expect(planTool.annotations?.readOnlyHint).toBe(true);
      for (const name of [
        "kubik_create_run",
        "kubik_create_race",
        "kubik_create_session",
        "kubik_plan",
      ]) {
        const schema = tools.find((t) => t.name === name)!.inputSchema as {
          properties?: Record<string, { items?: { enum?: string[] } }>;
        };
        expect(schema.properties?.require?.items?.enum).toEqual([
          "ports",
          "pause",
          "background",
          "gpu",
          "fault-injection",
          "custom-image",
        ]);
      }

      const planRes = await client.callTool({
        name: "kubik_plan",
        arguments: {
          kind: "session",
          require: ["gpu"],
          size: "large",
          ttl_seconds: 600,
          response_format: "json",
        },
      });
      expect(planRes.isError).not.toBe(true);
      expect(planRes.structuredContent).toMatchObject({
        ok: false,
        reason: "capabilities_unsupported",
        kind: "session",
      });
      expect(seenPlans[0]).toMatchObject({
        kind: "session",
        require: ["gpu"],
        size: "large",
        ttlSeconds: 600,
      });

      const planMd = await client.callTool({
        name: "kubik_plan",
        arguments: {},
      });
      const planText = (planMd.content[0] as { text: string }).text;
      expect(planText).toContain("not placeable");
      expect(planText).toContain("skipped (capabilities_unsupported)");
      expect(planText).toContain(
        "sessions_unsupported): Provider does not support Sessions",
      );
      expect(seenPlans[1].kind).toBe("run");
      expect("require" in seenPlans[1]).toBe(false);

      await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo 1", require: ["gpu"], wait: false },
      });
      expect(seenRuns[0].require).toEqual(["gpu"]);
      await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "echo 1",
          providers: ["daytona", "instabox"],
          require: ["ports"],
          wait: false,
        },
      });
      expect(seenRaces[0].require).toEqual(["ports"]);
      await client.callTool({
        name: "kubik_create_session",
        arguments: { require: ["background"] },
      });
      expect(seenSessions[0].require).toEqual(["background"]);

      const badRequire = await client.callTool({
        name: "kubik_plan",
        arguments: { require: ["teleport"] },
      });
      expect(badRequire.isError).toBe(true);
      const dupRequire = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo 1", require: ["gpu", "gpu"] },
      });
      expect(dupRequire.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("sends Remote BYOK credentials on Runs and Run or Session plans, never on Races", async () => {
    const remoteByok = { smolmachinesApiKey: "smol-caller-key" };
    const seenRuns: RunOptions[] = [];
    const seenPlans: PlanOptions[] = [];
    const seenRaces: RaceOptions[] = [];
    const mock = makeMockKubikClient({
      run: async (opts) => {
        seenRuns.push(opts);
        return makeRunDetail();
      },
      plan: async (opts) => {
        seenPlans.push(opts ?? {});
        return {
          ok: true,
          reason: "ok",
          message: "ok",
          kind: opts?.kind ?? "run",
          strategy: "fastest",
          placement: null,
          fallbacks: [],
          estimatedCostUsd: 0,
          quickFallbackMs: null,
          walk: [],
        };
      },
      race: async (opts) => {
        seenRaces.push(opts);
        return { raceId: "race_1", runIds: [], deduplicated: false };
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
      remoteByok,
    });
    try {
      const run = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo 1" },
      });
      expect(run.isError).not.toBe(true);
      expect(seenRuns[0]).toMatchObject({ byok: remoteByok, wait: true });

      for (const kind of ["run", "session", "race"]) {
        await client.callTool({
          name: "kubik_plan",
          arguments: {
            kind,
            ...(kind === "race" ? { providers: ["daytona", "boxd"] } : {}),
          },
        });
      }
      expect(seenPlans.map((plan) => plan.byok)).toEqual([
        remoteByok,
        remoteByok,
        undefined,
      ]);

      await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "echo 1",
          providers: ["daytona", "boxd"],
          wait: false,
        },
      });
      expect(seenRaces).toHaveLength(1);
      expect("byok" in seenRaces[0]).toBe(false);
    } finally {
      await close();
    }
  });

  it("surfaces a clear error for wait=false with BYOK instead of using shared keys", async () => {
    let requests = 0;
    const { client, close } = await connectTestClient({
      client: createRemoteKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_test",
        fetch: async () => {
          requests += 1;
          return new Response("{}");
        },
      }),
      mode: "remote",
      remoteByok: { smolmachinesApiKey: "smol-caller-key" },
    });
    try {
      const result = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo 1", wait: false },
      });
      expect(result.isError).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain("400 bad_request");
      expect(text).toContain("wait: true");
      expect(text).not.toContain("smol-caller-key");
      expect(requests).toBe(0);
    } finally {
      await close();
    }
  });

  it("executes Runs (awaited with progress, wait=false, get, kill, log truncation) and Races", async () => {
    let racePolls = 0;
    const seenRuns: RunOptions[] = [];
    const seenRaces: RaceOptions[] = [];
    const mock = makeMockKubikClient({
      run: async (opts) => {
        seenRuns.push(opts);
        if (opts.wait === false) {
          return {
            runId: "run_async_1",
            status: "queued",
            deduplicated: false,
          };
        }
        opts.onStdout?.("hello stdout\n");
        return makeRunDetail();
      },
      race: async (opts) => {
        seenRaces.push(opts);
        return {
          raceId: "race_1",
          runIds: ["r1", "r2"],
          deduplicated: false,
        };
      },
      getRun: async (runId) => {
        if (runId === "run_huge_logs") {
          const hugeLogs = Array.from({ length: 120 }, (_, i) => ({
            _id: `l_${i}`,
            _creationTime: 1_700_000_000_000 + i,
            runId,
            attemptId: "att_1",
            seq: i + 1,
            stream: "stdout" as const,
            text: "x".repeat(400),
            ts: 1_700_000_000_000 + i,
          }));
          return makeRunDetail({ logs: hugeLogs, nextAfterSeq: 120 });
        }
        return makeRunDetail();
      },
      getRace: async (raceId): Promise<RaceDetail> => {
        racePolls += 1;
        return {
          race: {
            _id: raceId,
            _creationTime: 1_700_000_000_000,
            source: "sdk",
            command: "uname -a",
            runtime: "bash",
            presetId: null,
            providerIds: ["daytona", "instabox"],
            runIds: ["r1", "r2"],
            createdAt: 1_700_000_000_000,
          },
          status: racePolls >= 2 ? "completed" : "running",
          fastestRunId: racePolls >= 2 ? "r2" : null,
          fastestProviderId: racePolls >= 2 ? "instabox" : null,
          cheapestRunId: racePolls >= 2 ? "r2" : null,
          cheapestProviderId: racePolls >= 2 ? "instabox" : null,
          completedCount: racePolls >= 2 ? 2 : 1,
          totalCount: 2,
          lanes: [],
        };
      },
    });

    const { client, close } = await connectTestClient({
      client: mock,
      mode: "standalone",
      racePollIntervalMs: 1,
    });

    try {
      const progressEvents: string[] = [];
      const awaitedRun = await client.callTool(
        {
          name: "kubik_create_run",
          arguments: { command: "echo ok", response_format: "json" },
        },
        {
          onprogress: (p) => {
            if (p.message) progressEvents.push(p.message);
          },
        },
      );
      expect(awaitedRun.isError).not.toBe(true);
      expect(progressEvents.some((m) => m.includes("stdout"))).toBe(true);

      const asyncRun = await client.callTool({
        name: "kubik_create_run",
        arguments: {
          command: "sleep 10",
          size: "large",
          wait: false,
          response_format: "json",
        },
      });
      expect(asyncRun.structuredContent).toEqual({
        runId: "run_async_1",
        status: "queued",
        deduplicated: false,
      });
      expect("size" in seenRuns[0]).toBe(false);
      expect(seenRuns[1].size).toBe("large");

      const badRunSize = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo no", size: "giant", wait: false },
      });
      expect(badRunSize.isError).toBe(true);

      const hugeRun = await client.callTool({
        name: "kubik_get_run",
        arguments: { run_id: "run_huge_logs", response_format: "json" },
      });
      const hugeText = (hugeRun.content[0] as { text: string }).text;
      expect(hugeText.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      expect(
        (hugeRun.structuredContent as { logsTruncated?: boolean })
          .logsTruncated,
      ).toBe(true);

      const killRun = await client.callTool({
        name: "kubik_kill_run",
        arguments: { run_id: "run_async_1" },
      });
      expect(killRun.isError).not.toBe(true);

      const raceEvents: string[] = [];
      const raceRes = await client.callTool(
        {
          name: "kubik_create_race",
          arguments: {
            command: "uname -a",
            providers: ["daytona", "instabox"],
            response_format: "json",
          },
        },
        {
          onprogress: (p) => {
            if (p.message) raceEvents.push(p.message);
          },
        },
      );
      expect(raceRes.isError).not.toBe(true);
      expect(raceRes.structuredContent).toMatchObject({
        status: "completed",
        fastestProviderId: "instabox",
      });
      expect(raceEvents.some((m) => m.includes("1/2 lanes"))).toBe(true);

      const asyncRace = await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "uname -a",
          providers: ["daytona", "instabox"],
          size: "medium",
          wait: false,
          response_format: "json",
        },
      });
      expect(asyncRace.structuredContent).toMatchObject({ raceId: "race_1" });
      expect("size" in seenRaces[0]).toBe(false);
      expect(seenRaces[1].size).toBe("medium");

      const badRaceSize = await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "uname -a",
          providers: ["daytona", "instabox"],
          size: "giant",
          wait: false,
        },
      });
      expect(badRaceSize.isError).toBe(true);

      const gotRace = await client.callTool({
        name: "kubik_get_race",
        arguments: { race_id: "race_1" },
      });
      expect(gotRace.isError).not.toBe(true);
    } finally {
      await close();
    }
  });
});
