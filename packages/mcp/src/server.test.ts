// @vitest-environment node
import { type RaceDetail } from "@kubik-dev/sdk";
import { describe, expect, it } from "vitest";
import { CHARACTER_LIMIT } from "./constants.js";
import {
  connectTestClient,
  makeMockKubikClient,
  makeProviderInfo,
  makeRunDetail,
} from "./testHelpers.js";

describe("kubik-mcp server (tools, runs, races)", () => {
  it("registers all 18 tools with annotations, validates strict schemas, and serves Providers & Route Preview", async () => {
    const mock = makeMockKubikClient({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona", name: "Daytona" }),
        makeProviderInfo({
          providerId: "instabox",
          name: "InstaBox",
          hourlyUsd: 0.034,
          inCooldown: true,
          cooldownUntil: 1_700_000_060_000,
        }),
      ],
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
        "kubik_kill_run",
        "kubik_kill_session_command",
        "kubik_list_providers",
        "kubik_list_sessions",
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

      // Markdown default (no structuredContent)
      const mdRes = await client.callTool({
        name: "kubik_list_providers",
        arguments: {},
      });
      expect(mdRes.isError).not.toBe(true);
      expect(mdRes.structuredContent).toBeUndefined();
      expect((mdRes.content[0] as { text: string }).text).toContain("InstaBox");

      // JSON mode (returns structuredContent + matching text)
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

  it("executes Runs (awaited with progress, wait=false, get, kill, log truncation) and Races", async () => {
    let racePolls = 0;
    const mock = makeMockKubikClient({
      run: async (opts) => {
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
          wait: false,
          response_format: "json",
        },
      });
      expect(asyncRun.structuredContent).toEqual({
        runId: "run_async_1",
        status: "queued",
        deduplicated: false,
      });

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
          wait: false,
          response_format: "json",
        },
      });
      expect(asyncRace.structuredContent).toMatchObject({ raceId: "race_1" });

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
