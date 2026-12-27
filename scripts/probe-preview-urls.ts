// Run with: bun --env-file=.env.convex scripts/probe-preview-urls.ts <provider>
import {
  type PreviewUrl,
  type ProviderId,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import { createBlaxelAdapter } from "../packages/sdk/src/providers/blaxel.js";
import { createBoxdAdapter } from "../packages/sdk/src/providers/boxd.js";
import { createDaytonaAdapter } from "../packages/sdk/src/providers/daytona.js";
import { createInstaboxAdapter } from "../packages/sdk/src/providers/instabox.js";
import { createLuxorAdapter } from "../packages/sdk/src/providers/luxor.js";

const PROVIDERS = [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
] as const satisfies readonly ProviderId[];
type PreviewProviderId = (typeof PROVIDERS)[number];
const PREVIEW_PORT = 8787;
const TTL_SECONDS = 300;
const FETCH_ATTEMPTS = 15;
const FETCH_RETRY_DELAY_MS = 800;
const FETCH_TIMEOUT_MS = 5_000;

const ADAPTERS: Record<PreviewProviderId, SandboxProviderAdapter> = {
  daytona: createDaytonaAdapter(),
  blaxel: createBlaxelAdapter(),
  instabox: createInstaboxAdapter(),
  boxd: createBoxdAdapter(),
  luxor: createLuxorAdapter(),
};

const PREVIEW_TOKEN_HOST_PATTERN =
  /(\b\d+-)[a-z0-9-]+(\.(?:daytonaproxy\d+\.net|instabox\.tech))\b/gi;

function scrubText(text: string): string {
  return text
    .replace(/([?&](?:bl_preview_token|_token)=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(
      /([?&](?:token|api[-_]?key|secret|authorization)=)[^&\s"']+/gi,
      "$1[REDACTED]",
    )
    .replace(
      /(x-[a-z0-9-]*-preview-token\s*[:=]\s*)[^\s,;"'}]+/gi,
      "$1[REDACTED]",
    )
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(
      /(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]{3,}|(?:lx|tk)_[A-Za-z0-9]{20,})/g,
      "[REDACTED]",
    )
    .replace(/https?:\/\/[^\s"']+/gi, "[REDACTED URL]")
    .replace(PREVIEW_TOKEN_HOST_PATTERN, "$1[REDACTED]$2");
}

function errorSummary(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : String(error);
  const scrubbed = scrubText(message).replace(/\s+/g, " ").trim();
  return scrubbed.length > 200 ? `${scrubbed.slice(0, 197)}...` : scrubbed;
}

function hostOnly(url: string): string {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.replace(
      PREVIEW_TOKEN_HOST_PATTERN,
      "$1[REDACTED]$2",
    );
    return `${parsed.protocol}//${hostname}${parsed.port ? `:${parsed.port}` : ""}`;
  } catch {
    return "invalid-url";
  }
}

function buildServerScript(nonceBody: string): string {
  return [
    "import http.server",
    "import socketserver",
    `BODY = ${JSON.stringify(nonceBody)}.encode()`,
    "class Handler(http.server.BaseHTTPRequestHandler):",
    "    def do_GET(self):",
    "        self.send_response(200)",
    '        self.send_header("Content-Type", "text/plain")',
    '        self.send_header("Content-Length", str(len(BODY)))',
    "        self.end_headers()",
    "        self.wfile.write(BODY)",
    "    def log_message(self, fmt, *args):",
    "        pass",
    "class Server(socketserver.TCPServer):",
    "    allow_reuse_address = True",
    `with Server(("0.0.0.0", ${PREVIEW_PORT}), Handler) as server:`,
    "    server.serve_forever()",
    "",
  ].join("\n");
}

function buildWaitScript(): string {
  return [
    "import socket",
    "import sys",
    "import time",
    "for _ in range(60):",
    "    try:",
    `        with socket.create_connection(("127.0.0.1", ${PREVIEW_PORT}), 0.25):`,
    '            print("ready")',
    "            sys.exit(0)",
    "    except OSError:",
    "        time.sleep(0.25)",
    'print("not ready")',
    "sys.exit(1)",
    "",
  ].join("\n");
}

function setCookiePairs(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/,(?=\s*[^;,=\s]+\s*=)/)
    .map((part) => part.split(";")[0]?.trim() ?? "")
    .filter((pair) => pair.includes("="));
}

async function fetchOnce(
  url: string,
  timeoutMs: number,
): Promise<{ status: number; body: string; chain: number[] }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const initialOrigin = new URL(url).origin;
  const cookies = new Map<string, string>();
  const chain: number[] = [];
  let current = url;
  try {
    for (let hop = 0; hop < 5; hop += 1) {
      const headers = new Headers();
      if (cookies.size > 0 && new URL(current).origin === initialOrigin) {
        headers.set(
          "Cookie",
          [...cookies.entries()]
            .map(([name, value]) => `${name}=${value}`)
            .join("; "),
        );
      }
      const response = await fetch(current, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: controller.signal,
      });
      chain.push(response.status);
      const headerBag = response.headers as Headers & {
        getSetCookie?: () => string[];
      };
      const setCookies =
        typeof headerBag.getSetCookie === "function"
          ? headerBag.getSetCookie()
          : setCookiePairs(response.headers.get("set-cookie"));
      for (const pair of setCookies) {
        const [clean] = pair.split(";");
        const trimmed = clean?.trim() ?? "";
        const eq = trimmed.indexOf("=");
        if (eq > 0) {
          cookies.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
        }
      }
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel().catch(() => {});
        current = new URL(location, current).toString();
        continue;
      }
      const body = await response.text();
      return { status: response.status, body, chain };
    }
    return { status: 508, body: "", chain };
  } finally {
    clearTimeout(timer);
  }
}

async function probeProvider(providerId: PreviewProviderId): Promise<boolean> {
  const adapter = ADAPTERS[providerId];
  console.log(`\n${providerId} live preview probe`);
  if (!adapter.configured()) {
    console.log("Result: SKIPPED (credentials missing)");
    return false;
  }
  if (!adapter.createSessionSandbox) {
    console.log("Result: FAIL (adapter has no Session create)");
    return false;
  }

  const nonce = globalThis.crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const nonceBody = `kubik-preview-ok-${nonce}`;
  const startedAt = Date.now();
  let handle: SessionSandboxHandle | undefined;
  let passed = false;
  let preview: PreviewUrl | undefined;
  let httpStatus: number | string = "none";
  let httpChain: number[] = [];
  let attemptsUsed = 0;
  let probeError = "";
  let probeSeconds = 0;

  try {
    handle = await adapter.createSessionSandbox({
      sessionId: `probe-preview-${providerId}-${Date.now()}`,
      ttlSeconds: TTL_SECONDS,
      maxTtlSeconds: TTL_SECONDS,
      attemptNumber: 1,
    });
    const bootSeconds = (Date.now() - startedAt) / 1000;
    console.log(`Boot seconds: ${bootSeconds.toFixed(1)}`);

    const encoder = new TextEncoder();
    await handle.writeFile(
      "/tmp/kubik-preview-server.py",
      encoder.encode(buildServerScript(nonceBody)),
    );
    await handle.writeFile(
      "/tmp/kubik-preview-wait.py",
      encoder.encode(buildWaitScript()),
    );
    await handle.startDetached(
      "python3 -u /tmp/kubik-preview-server.py >/tmp/kubik-preview-server.log 2>&1",
    );
    const wait = await handle.exec("python3 /tmp/kubik-preview-wait.py", {
      timeoutSeconds: 25,
    });
    if (wait.exitCode !== 0) {
      throw new Error(
        `listener did not start (exit ${wait.exitCode}): ${wait.stderr || wait.stdout}`,
      );
    }

    if (!handle.getPreviewUrl) {
      throw new Error("Session handle does not implement getPreviewUrl");
    }
    preview = await handle.getPreviewUrl(PREVIEW_PORT, {
      access: "auto",
      ttlSeconds: TTL_SECONDS,
    });
    console.log(`Host: ${hostOnly(preview.url)}`);
    console.log(`Access: ${preview.access}`);
    console.log(
      `Expires at: ${preview.expiresAt === null ? "null" : new Date(preview.expiresAt).toISOString()}`,
    );
    console.log(`Port: ${preview.port}`);

    const probeStartedAt = Date.now();
    for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
      attemptsUsed = attempt;
      try {
        const response = await fetchOnce(preview.url, FETCH_TIMEOUT_MS);
        httpStatus = response.status;
        httpChain = response.chain;
        if (response.status === 200 && response.body.includes(nonceBody)) {
          passed = true;
          probeError = "";
          break;
        }
        probeError =
          response.status === 200
            ? "HTTP 200 but body did not contain the nonce"
            : `HTTP ${response.chain.join(" -> ") || response.status}`;
      } catch (error) {
        httpStatus = "fetch-error";
        probeError = errorSummary(error);
      }
      if (attempt < FETCH_ATTEMPTS) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, FETCH_RETRY_DELAY_MS),
        );
      }
    }
    probeSeconds = (Date.now() - probeStartedAt) / 1000;
  } catch (error) {
    probeSeconds = (Date.now() - startedAt) / 1000;
    probeError = errorSummary(error);
  } finally {
    if (handle) {
      try {
        if (adapter.killByRef) {
          await adapter.killByRef(handle.nativeId);
        } else {
          await handle.kill();
        }
        console.log("Teardown: killed by exact ref");
      } catch (cleanupError) {
        console.error(
          `[probe-preview-urls] Cleanup failed for ${providerId} (${errorSummary(cleanupError)}).`,
        );
      }
      await handle.dispose?.().catch(() => {});
    }
  }

  console.log(`HTTP status: ${String(httpStatus)}`);
  if (httpChain.length > 1) {
    console.log(`HTTP chain: ${httpChain.join(" -> ")}`);
  }
  console.log(`Attempts: ${attemptsUsed}`);
  console.log(`Probe seconds: ${probeSeconds.toFixed(1)}`);
  if (!passed && probeError) {
    console.log(`Error: ${probeError}`);
  }
  console.log(`Result: ${passed ? "PASS" : "FAIL"}`);
  return passed;
}

async function main(): Promise<void> {
  const [providerArg] = process.argv.slice(2);
  if (!providerArg || !PROVIDERS.includes(providerArg as PreviewProviderId)) {
    console.error(
      `Usage: bun --env-file=.env.convex scripts/probe-preview-urls.ts <${PROVIDERS.join("|")}>`,
    );
    process.exitCode = 1;
    return;
  }
  const passed = await probeProvider(providerArg as PreviewProviderId);
  if (!passed) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`[probe-preview-urls] Unhandled error: ${errorSummary(error)}`);
  process.exitCode = 1;
});
