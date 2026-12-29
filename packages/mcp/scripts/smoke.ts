/**
 * Built-server self-check: spawns `dist/index.js` over stdio in Standalone mode
 * (zero cloud credentials required) and exercises tools, resources, prompts,
 * and schema rejection via `@modelcontextprotocol/client`.
 */
import { strict as assert } from "node:assert";
import type { Plan } from "@kubik-dev/sdk";
import { Client } from "@modelcontextprotocol/client";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/client/stdio";

const EXPECTED_TOOLS = [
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
];

const client = new Client({ name: "kubik-mcp-smoke", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/index.js"],
  env: {
    ...getDefaultEnvironment(),
    KUBIK_DOCKER_ENABLED: "1",
    DOCKER_HOST: "",
    KUBIK_DOCKER_IMAGE: "",
  },
});

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), EXPECTED_TOOLS);

  const providersJson = await client.callTool({
    name: "kubik_list_providers",
    arguments: { response_format: "json" },
  });
  assert.ok(!providersJson.isError, "kubik_list_providers (json) failed");
  const structured = providersJson.structuredContent as {
    providers: Array<{ providerId: string; kind: string; status: string }>;
  };
  assert.equal(structured.providers.length, 12);
  assert.ok(
    structured.providers.some((provider) => provider.providerId === "boat"),
  );
  assert.deepEqual(
    structured.providers
      .filter((p) => p.status === "healthy")
      .map((p) => [p.providerId, p.kind]),
    [["docker", "local"]],
  );

  const providersMd = await client.callTool({
    name: "kubik_list_providers",
    arguments: {},
  });
  assert.ok(!providersMd.isError, "kubik_list_providers (markdown) failed");
  assert.equal(providersMd.structuredContent, undefined);
  assert.ok(
    JSON.stringify(providersMd.content).includes("local container (not a VM)"),
  );

  const preview = await client.callTool({
    name: "kubik_route_preview",
    arguments: { policy: "cheapest", response_format: "json" },
  });
  assert.ok(!preview.isError, "kubik_route_preview failed");

  const plan = await client.callTool({
    name: "kubik_plan",
    arguments: {
      provider: "docker",
      require: ["background"],
      response_format: "json",
    },
  });
  assert.ok(!plan.isError, "kubik_plan failed");
  const placementPlan = plan.structuredContent as Plan;
  assert.equal(placementPlan.ok, true);
  assert.equal(placementPlan.placement?.providerId, "docker");
  assert.equal(placementPlan.estimatedCostUsd, 0);

  // Invalid tool input must be rejected with isError: true
  const invalid = await client.callTool({
    name: "kubik_create_race",
    arguments: { command: "echo hi", providers: ["daytona", "daytona"] },
  });
  assert.equal(invalid.isError, true, "duplicate race providers must fail");

  const sessionPreview = await client.callTool({
    name: "kubik_get_session_preview",
    arguments: {
      sessionId: "missing",
      port: 8787,
      access: "signed",
      ttlSeconds: 90,
    },
  });
  assert.equal(sessionPreview.isError, true);
  assert.match(
    JSON.stringify(sessionPreview.content),
    /Not found: Session not found/,
  );

  const { resources } = await client.listResources();
  assert.equal(
    resources.some((r) => r.uri === "kubik://providers"),
    true,
  );

  const resource = await client.readResource({ uri: "kubik://providers" });
  assert.equal(resource.contents.length, 1);

  const { prompts } = await client.listPrompts();
  assert.deepEqual(prompts.map((p) => p.name).sort(), [
    "kubik_debug_in_session",
    "kubik_race_and_recommend",
  ]);

  console.error("Smoke test passed");
} finally {
  await client.close().catch(() => {});
}
