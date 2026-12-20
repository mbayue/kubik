// @vitest-environment node
import { ResourceNotFoundError } from "@modelcontextprotocol/server";
import { KubikError as SdkKubikError } from "@kubik-dev/sdk";
import { describe, expect, it } from "vitest";
import {
  connectTestClient,
  makeMockKubikClient,
  makeRunDetail,
} from "./testHelpers.js";

describe("kubik-mcp server (resources & prompts)", () => {
  it("exposes all 4 Resources (including 404 ResourceNotFoundError) and 2 workflow Prompts", async () => {
    const mock = makeMockKubikClient({
      getRun: async (runId) => {
        if (runId === "missing_run") {
          throw new SdkKubikError(404, "not_found", "Run not found", false);
        }
        return makeRunDetail();
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual(["kubik://providers"]);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
        "kubik://races/{raceId}",
        "kubik://runs/{runId}",
        "kubik://sessions/{sessionId}",
      ]);

      const providersRes = await client.readResource({
        uri: "kubik://providers",
      });
      expect(
        JSON.parse((providersRes.contents[0] as { text: string }).text)
          .providers,
      ).toHaveLength(1);

      const runRes = await client.readResource({ uri: "kubik://runs/run_1" });
      expect(
        JSON.parse((runRes.contents[0] as { text: string }).text).run._id,
      ).toBe("run_1");

      const raceRes = await client.readResource({
        uri: "kubik://races/race_1",
      });
      expect(
        JSON.parse((raceRes.contents[0] as { text: string }).text).race._id,
      ).toBe("race_1");

      const sessRes = await client.readResource({
        uri: "kubik://sessions/sess_1",
      });
      expect(
        JSON.parse((sessRes.contents[0] as { text: string }).text).session._id,
      ).toBe("sess_1");

      let missingRunErr: unknown;
      try {
        await client.readResource({ uri: "kubik://runs/missing_run" });
      } catch (err) {
        missingRunErr = err;
      }
      const expectedNotFound = new ResourceNotFoundError(
        "kubik://runs/missing_run",
      );
      expect(missingRunErr).toBeDefined();
      expect((missingRunErr as { code?: number }).code).toBe(
        expectedNotFound.code,
      );
      expect((missingRunErr as { message?: string }).message).toContain(
        "Resource not found: kubik://runs/missing_run",
      );

      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual([
        "kubik_debug_in_session",
        "kubik_race_and_recommend",
      ]);

      const racePrompt = await client.getPrompt({
        name: "kubik_race_and_recommend",
        arguments: { command: "python3 --version", runtime: "python" },
      });
      expect(
        (racePrompt.messages[0].content as { text: string }).text,
      ).toContain("kubik_create_race");

      const debugPrompt = await client.getPrompt({
        name: "kubik_debug_in_session",
        arguments: {
          task: "Run pytest",
          provider: "daytona",
          ttl_seconds: "1800",
        },
      });
      expect(
        (debugPrompt.messages[0].content as { text: string }).text,
      ).toContain("kubik_close_session");
    } finally {
      await close();
    }
  });
});
