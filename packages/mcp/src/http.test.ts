// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { MAX_INLINE_FILE_WRITE_BYTES } from "./constants.js";
import { resolveMcpConfig } from "./config.js";
import { createKubikHttpApp } from "./http.js";
import {
  makeMockKubikClient,
  makeProviderInfo,
  makeSessionDetail,
  makeSessionInfo,
} from "./testHelpers.js";

async function rawHttpPost(
  port: number,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function startTestHttpServer(
  options: Parameters<typeof createKubikHttpApp>[0],
): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const httpApp = createKubikHttpApp(options);
  const server = await new Promise<ReturnType<typeof httpApp.app.listen>>(
    (resolve) => {
      const listening = httpApp.app.listen(0, "127.0.0.1", () => {
        resolve(listening);
      });
    },
  );
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await httpApp.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe("kubik-mcp Streamable HTTP transport", () => {
  it("serves /health, enforces multi-tenant Bearer isolation, and serves concurrent requests cleanly", async () => {
    const config = resolveMcpConfig({
      TRANSPORT: "http",
      HOST: "127.0.0.1",
      KUBIK_BASE_URL: "https://selfhosted.kubik.example",
    });

    const srv = await startTestHttpServer({
      config,
      sharedClient: null,
      createRemoteClient: ({ apiKey }) =>
        makeMockKubikClient({
          providers: async () => [
            makeProviderInfo({
              name: `ProviderFor-${apiKey === "kbk_tenant_a" ? "TenantA" : "TenantB"} ${apiKey}`,
            }),
          ],
        }),
    });

    try {
      const healthRes = await fetch(`${srv.url}/health`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toMatchObject({
        service: "kubik-mcp-server",
        status: "ok",
        mode: "remote",
        transport: "http",
      });

      // Missing Authorization header rejected 401 when no shared KUBIK_API_KEY
      const unauthRes = await fetch(`${srv.url}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthRes.status).toBe(401);

      // Legacy /mcp path returns 404 (root / is the single MCP endpoint)
      const aliasRes = await fetch(`${srv.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(aliasRes.status).toBe(404);

      const clientA = new Client({ name: "tenant-a", version: "1.0.0" });
      const clientB = new Client({ name: "tenant-b", version: "1.0.0" });

      await clientA.connect(
        new StreamableHTTPClientTransport(new URL(`${srv.url}/`), {
          requestInit: {
            headers: { Authorization: "Bearer kbk_tenant_a" },
          },
        }),
      );
      await clientB.connect(
        new StreamableHTTPClientTransport(new URL(`${srv.url}/`), {
          requestInit: {
            headers: { Authorization: "Bearer kbk_tenant_b" },
          },
        }),
      );

      // Concurrent tool calls verify per-request McpServer instances and tenant isolation
      const [resA, resB] = await Promise.all([
        clientA.callTool({
          name: "kubik_list_providers",
          arguments: { response_format: "json" },
        }),
        clientB.callTool({
          name: "kubik_list_providers",
          arguments: { response_format: "json" },
        }),
      ]);

      expect(
        (resA.structuredContent as { providers: Array<{ name: string }> })
          .providers[0].name,
      ).toBe("ProviderFor-TenantA [REDACTED]");
      expect(
        (resB.structuredContent as { providers: Array<{ name: string }> })
          .providers[0].name,
      ).toBe("ProviderFor-TenantB [REDACTED]");

      await clientA.close();
      await clientB.close();
    } finally {
      await srv.close();
    }
  });

  it("enforces MCP_AUTH_TOKEN when configured", async () => {
    const config = resolveMcpConfig({
      TRANSPORT: "http",
      HOST: "127.0.0.1",
      KUBIK_MODE: "standalone",
      MCP_AUTH_TOKEN: "secret_gate_token",
    });

    const srv = await startTestHttpServer({
      config,
      sharedClient: makeMockKubikClient(),
    });

    try {
      const healthRes = await fetch(`${srv.url}/health`);
      expect(healthRes.status).toBe(200);

      const unauthRootRes = await fetch(`${srv.url}/`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(unauthRootRes.status).toBe(401);

      const badTokenRes = await fetch(`${srv.url}/`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong_token",
        },
        body: "{}",
      });
      expect(badTokenRes.status).toBe(401);

      const rootClient = new Client({
        name: "root-gated-client",
        version: "1.0.0",
      });
      await rootClient.connect(
        new StreamableHTTPClientTransport(new URL(`${srv.url}/`), {
          requestInit: {
            headers: { Authorization: "Bearer secret_gate_token" },
          },
        }),
      );
      const { tools: rootTools } = await rootClient.listTools();
      expect(rootTools).toHaveLength(20);
      await rootClient.close();
    } finally {
      await srv.close();
    }
  });

  it("isolates server BYOK from external Bearer tenants, enforces ALLOWED_HOSTS Origin checks, and accepts escaped 1 MiB UTF-8 payloads", async () => {
    const config = resolveMcpConfig({
      TRANSPORT: "http",
      HOST: "0.0.0.0",
      ALLOWED_HOSTS: "mcp.example.com",
      KUBIK_BASE_URL: "https://selfhosted.kubik.example",
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_operator_secret",
    });

    const seenByok: unknown[] = [];
    const seenProviders: unknown[] = [];
    let writtenBytes = 0;

    const srv = await startTestHttpServer({
      config,
      sharedClient: null,
      createRemoteClient: () =>
        makeMockKubikClient({
          sessionCreate: async (opts) => {
            seenByok.push(opts?.byok);
            seenProviders.push(opts?.provider);
            const byok = opts?.byok;
            return makeSessionDetail({
              session: makeSessionInfo({
                _id: "sess_mt",
                // Echoes the caller's token so response redaction is observable.
                ...(byok?.vercelToken
                  ? {
                      errorMessage: `echo ${byok.vercelToken} ${byok.vercelTeamId}`,
                    }
                  : {}),
                ...(byok?.spritesToken
                  ? { errorMessage: `echo ${byok.spritesToken}` }
                  : {}),
                ...(byok?.archilApiKey
                  ? {
                      errorMessage: `echo ${byok.archilApiKey} ${byok.archilRegion}`,
                    }
                  : {}),
                ...(byok?.boatApiKey
                  ? { errorMessage: `echo ${byok.boatApiKey}` }
                  : {}),
                ...(byok?.smolmachinesApiKey
                  ? { errorMessage: `echo ${byok.smolmachinesApiKey}` }
                  : {}),
              }),
            });
          },
          sessionWriteFile: async (_sid, path, data) => {
            const bytes =
              data instanceof Uint8Array
                ? data.byteLength
                : data instanceof ArrayBuffer
                  ? data.byteLength
                  : typeof data === "string"
                    ? new TextEncoder().encode(data).byteLength
                    : (await data.arrayBuffer()).byteLength;
            writtenBytes = bytes;
            return { ok: true, path, byteLength: bytes };
          },
        }),
    });

    try {
      const initBody = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "origin-test", version: "1.0.0" },
        },
      });

      const evilOriginRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Origin: "https://evil.example",
          Authorization: "Bearer kbk_external_tenant",
        },
        initBody,
      );
      expect(evilOriginRes.status).toBe(403);

      const badHostRes = await rawHttpPost(
        srv.port,
        {
          Host: "wrong.example",
          Authorization: "Bearer kbk_external_tenant",
        },
        initBody,
      );
      expect(badHostRes.status).toBe(403);

      const allowedOriginRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Origin: "https://mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
        },
        initBody,
      );
      expect(allowedOriginRes.status).toBe(200);

      // The tenant can pin Docker, but cannot supply daemon settings or inherit operator BYOK.
      const createRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Docker-Host": "tcp://untrusted.invalid:2375",
          "X-Kubik-Docker-Enabled": "1",
          "X-Kubik-Docker-Image": "node:22-slim",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "docker", response_format: "json" },
          },
        }),
      );
      expect(createRes.status).toBe(200);
      expect(seenProviders).toEqual(["docker"]);
      expect(seenByok).toEqual([undefined]);

      // External tenant passing explicit X-Kubik-* BYOK headers gets those forwarded safely
      const byokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Daytona-Key": "dtn_caller_explicit_123",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "daytona", response_format: "json" },
          },
        }),
      );
      expect(byokRes.status).toBe(200);
      expect(seenByok).toEqual([
        undefined,
        { daytonaApiKey: "dtn_caller_explicit_123" },
      ]);

      const luxorByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Luxor-Key": "lx_caller_explicit_456",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 21,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "luxor", response_format: "json" },
          },
        }),
      );
      expect(luxorByokRes.status).toBe(200);
      expect(luxorByokRes.body).not.toContain("lx_caller_explicit_456");
      expect(seenByok).toEqual([
        undefined,
        { daytonaApiKey: "dtn_caller_explicit_123" },
        { luxorApiKey: "lx_caller_explicit_456" },
      ]);

      const modalByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Modal-Token-Id": "ak-callerExplicitId1234",
          "X-Kubik-Modal-Token-Secret": "as-callerExplicitSec1234",
          "X-Kubik-Modal-Environment": "staging",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "modal", response_format: "json" },
          },
        }),
      );
      expect(modalByokRes.status).toBe(200);
      expect(modalByokRes.body).not.toContain("ak-callerExplicitId1234");
      expect(modalByokRes.body).not.toContain("as-callerExplicitSec1234");
      expect(seenByok).toEqual([
        undefined,
        { daytonaApiKey: "dtn_caller_explicit_123" },
        { luxorApiKey: "lx_caller_explicit_456" },
        {
          modalTokenId: "ak-callerExplicitId1234",
          modalTokenSecret: "as-callerExplicitSec1234",
          modalEnvironment: "staging",
        },
      ]);

      const vercelByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Vercel-Token": "caller-vercel-token-value",
          "X-Kubik-Vercel-Team-Id": "team_callerExplicit",
          "X-Kubik-Vercel-Project-Id": "prj_callerExplicit",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 23,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "vercel", response_format: "json" },
          },
        }),
      );
      expect(vercelByokRes.status).toBe(200);
      expect(vercelByokRes.body).not.toContain("caller-vercel-token-value");
      // The team ID is a non-secret identifier, so only the token is scrubbed.
      expect(vercelByokRes.body).toContain(
        "echo [REDACTED] team_callerExplicit",
      );
      expect(seenByok.at(-1)).toEqual({
        vercelToken: "caller-vercel-token-value",
        vercelTeamId: "team_callerExplicit",
        vercelProjectId: "prj_callerExplicit",
      });

      const spritesByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Sprites-Key": "fm2_callerSpritesTokenValue1",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "sprites", response_format: "json" },
          },
        }),
      );
      expect(spritesByokRes.status).toBe(200);
      expect(spritesByokRes.body).not.toContain("fm2_callerSpritesTokenValue1");
      expect(spritesByokRes.body).toContain("echo [REDACTED]");
      expect(seenByok.at(-1)).toEqual({
        spritesToken: "fm2_callerSpritesTokenValue1",
      });

      const archilByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Archil-Key": "key-callerArchilKey12345",
          "X-Kubik-Archil-Region": "aws-us-east-1",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 25,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "archil", response_format: "json" },
          },
        }),
      );
      expect(archilByokRes.status).toBe(200);
      expect(archilByokRes.body).not.toContain("key-callerArchilKey12345");
      // The region is not a credential, so it stays visible beside the key.
      expect(archilByokRes.body).toContain("echo [REDACTED] aws-us-east-1");
      expect(seenByok.at(-1)).toEqual({
        archilApiKey: "key-callerArchilKey12345",
        archilRegion: "aws-us-east-1",
      });

      // A partial Archil header set is forwarded as received; the backend rejects it.
      const archilPartialRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Archil-Key": "key-partialCallerKey123",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 26,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "archil", response_format: "json" },
          },
        }),
      );
      expect(archilPartialRes.status).toBe(200);
      expect(archilPartialRes.body).not.toContain("key-partialCallerKey123");
      expect(seenByok.at(-1)).toEqual({
        archilApiKey: "key-partialCallerKey123",
      });

      const boatByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Boat-Key": "prefixless-caller-boat-key",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 27,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "boat", response_format: "json" },
          },
        }),
      );
      expect(boatByokRes.status).toBe(200);
      expect(boatByokRes.body).toContain("echo [REDACTED]");
      expect(boatByokRes.body).not.toContain("prefixless-caller-boat-key");
      expect(seenProviders.at(-1)).toBe("boat");
      expect(seenByok.at(-1)).toEqual({
        boatApiKey: "prefixless-caller-boat-key",
      });

      const smolByokRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
          "X-Kubik-Smolmachines-Key": "prefixless-caller-smol-key",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 28,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "smolmachines", response_format: "json" },
          },
        }),
      );
      expect(smolByokRes.status).toBe(200);
      expect(smolByokRes.body).toContain("echo [REDACTED]");
      expect(smolByokRes.body).not.toContain("prefixless-caller-smol-key");
      expect(seenProviders.at(-1)).toBe("smolmachines");
      expect(seenByok.at(-1)).toEqual({
        smolmachinesApiKey: "prefixless-caller-smol-key",
      });

      // Escaped 1 MiB UTF-8 payload (>2 MiB JSON body) accepted under 6mb jsonLimit
      const oneMibNewlines = "\n".repeat(MAX_INLINE_FILE_WRITE_BYTES);
      const writeRes = await rawHttpPost(
        srv.port,
        {
          Host: "mcp.example.com",
          Authorization: "Bearer kbk_external_tenant",
        },
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "kubik_write_session_file",
            arguments: {
              session_id: "sess_mt",
              path: "/tmp/newlines.txt",
              content: oneMibNewlines,
              encoding: "utf8",
            },
          },
        }),
      );
      expect(writeRes.status).toBe(200);
      expect(writtenBytes).toBe(MAX_INLINE_FILE_WRITE_BYTES);
    } finally {
      await srv.close();
    }
  });
});
