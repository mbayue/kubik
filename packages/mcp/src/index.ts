#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import type { KubikClient } from "@kubik-dev/sdk";
import {
  collectKnownSecrets,
  createConfiguredKubikClient,
  resolveMcpConfig,
  type KubikMcpMode,
  type McpEnvMap,
  type McpRuntimeConfig,
  type McpTransportMode,
} from "./config.js";
import {
  CHARACTER_LIMIT,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  SERVER_NAME,
  SERVER_VERSION,
} from "./constants.js";
import {
  createKubikHttpApp,
  type KubikHttpApp,
  type KubikHttpAppHandler,
  type KubikHttpAppOptions,
  type KubikHttpServerHandle,
} from "./http.js";
import { logStderr } from "./redact.js";
import { createKubikMcpServer, type KubikMcpServerDeps } from "./server.js";

export {
  CHARACTER_LIMIT,
  createConfiguredKubikClient,
  createKubikHttpApp,
  createKubikMcpServer,
  resolveMcpConfig,
  SERVER_NAME,
  SERVER_VERSION,
  type KubikHttpApp,
  type KubikHttpAppHandler,
  type KubikHttpAppOptions,
  type KubikHttpServerHandle,
  type KubikMcpMode,
  type KubikMcpServerDeps,
  type McpEnvMap,
  type McpRuntimeConfig,
  type McpTransportMode,
};

async function runBoundedShutdown(
  client: KubikClient | null,
  closeOnExit: boolean,
  knownSecrets: readonly string[],
  extraClose?: () => Promise<void>,
): Promise<void> {
  const tasks: Array<Promise<void>> = [];
  if (extraClose) {
    tasks.push(
      extraClose().catch((err) => {
        logStderr(
          `Error closing MCP server resources: ${err instanceof Error ? err.message : String(err)}`,
          knownSecrets,
        );
      }),
    );
  }
  if (closeOnExit && client) {
    tasks.push(
      client
        .closeAll()
        .then((res) => {
          if (
            res.closedSessions > 0 ||
            res.killedRuns > 0 ||
            res.errors.length > 0 ||
            res.unconfirmedCleanups > 0
          ) {
            logStderr(
              `Shutdown teardown closedSessions=${res.closedSessions} killedRuns=${res.killedRuns} errors=${res.errors.length} unconfirmedCleanups=${res.unconfirmedCleanups}`,
              knownSecrets,
            );
          }
        })
        .catch((err) => {
          logStderr(
            `Error during Kubik closeAll teardown: ${err instanceof Error ? err.message : String(err)}`,
            knownSecrets,
          );
        }),
    );
  }
  if (tasks.length === 0) {
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, DEFAULT_SHUTDOWN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function isExecutedAsMain(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const argPath = fs.realpathSync(path.resolve(entry));
    return selfPath === argPath;
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const config = resolveMcpConfig(process.env);
  const sharedClient = createConfiguredKubikClient(config);

  let shutdownPromise: Promise<void> | null = null;
  const triggerShutdown = (
    extraClose?: () => Promise<void>,
    exitAfter?: number,
  ): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = runBoundedShutdown(
        sharedClient,
        config.closeOnExit,
        config.knownSecrets,
        extraClose,
      );
    }
    return shutdownPromise.finally(() => {
      if (exitAfter !== undefined) {
        process.exit(exitAfter);
      }
    });
  };

  if (config.transport === "http") {
    const httpApp = createKubikHttpApp({ config, sharedClient });
    const httpServer = httpApp.app.listen(config.port, config.host, () => {
      const addr = httpServer.address();
      const boundPort =
        typeof addr === "object" && addr !== null ? addr.port : config.port;
      const targetNote =
        config.mode === "remote" ? ` -> ${config.baseUrl}` : "";
      logStderr(
        `${SERVER_NAME} v${SERVER_VERSION} (${config.mode}${targetNote}) listening on http://${config.host}:${boundPort} (MCP on /, health on /health)`,
        config.knownSecrets,
      );
    });

    const closeHttp = () =>
      new Promise<void>((resolve) => {
        void httpApp
          .close()
          .catch((err) => {
            logStderr(
              `Error closing MCP HTTP app: ${err instanceof Error ? err.message : String(err)}`,
              config.knownSecrets,
            );
          })
          .finally(() => {
            httpServer.close(() => resolve());
          });
      });

    process.once("SIGINT", () => void triggerShutdown(closeHttp, 0));
    process.once("SIGTERM", () => void triggerShutdown(closeHttp, 0));
    return;
  }

  if (!sharedClient) {
    throw new Error(
      "Kubik client could not be initialized for stdio transport",
    );
  }

  const stdioHandle = serveStdio(
    () =>
      createKubikMcpServer({
        client: sharedClient,
        mode: config.mode,
        remoteByok: config.remoteByok,
        knownSecrets: config.knownSecrets,
      }),
    {
      onerror: (error) => {
        logStderr(`MCP stdio error: ${error.message}`, config.knownSecrets);
      },
    },
  );

  const closeStdio = () => stdioHandle.close();
  process.once("SIGINT", () => void triggerShutdown(closeStdio, 0));
  process.once("SIGTERM", () => void triggerShutdown(closeStdio, 0));
  process.stdin.once("end", () => void triggerShutdown(closeStdio, 0));
  process.stdin.once("close", () => void triggerShutdown(closeStdio, 0));

  const targetNote = config.mode === "remote" ? ` -> ${config.baseUrl}` : "";
  logStderr(
    `${SERVER_NAME} v${SERVER_VERSION} (${config.mode}${targetNote}) running on stdio`,
    config.knownSecrets,
  );
}

if (isExecutedAsMain()) {
  runCli().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    logStderr(
      `${SERVER_NAME} startup failed: ${message}`,
      collectKnownSecrets(process.env),
    );
    process.exit(1);
  });
}
