// Run with: bun --env-file=.env.convex scripts/probe-sizes.ts <provider> [size...]
// Image probe: bun --env-file=.env.convex scripts/probe-sizes.ts <provider> --image <ref>
// Vercel Sandbox and Archil need Node 22.19+ (their SDKs do not load under
// Bun), so probe them with:
//   node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/probe-sizes.ts vercel
//   node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/probe-sizes.ts archil
import { Daytona, type DaytonaConfig } from "@daytonaio/sdk";
import { createBlaxelAdapter } from "../packages/sdk/src/providers/blaxel.js";
import { createBoxdAdapter } from "../packages/sdk/src/providers/boxd.js";
import {
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ProviderId,
  type SandboxProviderAdapter,
  type SandboxSize,
  type SizeTableEntry,
} from "../packages/sdk/src/providers/adapter.js";
import { createDaytonaAdapter } from "../packages/sdk/src/providers/daytona.js";
import { createDockerAdapter } from "../packages/sdk/src/providers/docker.js";
import { createInstaboxAdapter } from "../packages/sdk/src/providers/instabox.js";
import { createLuxorAdapter } from "../packages/sdk/src/providers/luxor.js";
import { createModalAdapter } from "../packages/sdk/src/providers/modal.js";
import { createSpritesAdapter } from "../packages/sdk/src/providers/sprites.js";
import { createVercelAdapter } from "../packages/sdk/src/providers/vercel.js";
import { createBoatAdapter } from "../packages/sdk/src/providers/boat.js";
import { createArchilAdapter } from "../packages/sdk/src/providers/archil.js";
import { createSmolmachinesAdapter } from "../packages/sdk/src/providers/smolmachines.js";
import { PROVIDER_CATALOG } from "../packages/sdk/src/providers/catalog.js";
import {
  parseCustomImageRef,
  parseMissingSessionTools,
  REQUIRED_SESSION_TOOLS,
  REQUIRED_SESSION_TOOLS_CHECK_COMMAND,
} from "../packages/sdk/src/routing/engine.js";

const PROVIDERS: ProviderId[] = [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
  "docker",
  "modal",
  "vercel",
  "sprites",
  "archil",
  "boat",
  "smolmachines",
];

const CANDIDATES: Record<ProviderId, ProbeCandidate[]> = {
  smolmachines: SANDBOX_SIZES.map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
  docker: SANDBOX_SIZES.map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
  daytona: [
    { size: "small", vcpu: 1, memoryGb: 2 },
    { size: "medium", vcpu: 2, memoryGb: 4 },
    { size: "large", vcpu: 4, memoryGb: 8 },
  ],
  blaxel: [
    { size: "small", vcpu: 1, memoryGb: 2 },
    { size: "medium", vcpu: 2, memoryGb: 4 },
    { size: "large", vcpu: 4, memoryGb: 8 },
    { size: "xlarge", vcpu: 8, memoryGb: 16 },
  ],
  instabox: [
    { size: "small", vcpu: 1, memoryGb: 2 },
    { size: "medium", vcpu: 2, memoryGb: 4 },
    { size: "large", vcpu: 4, memoryGb: 8 },
  ],
  boxd: [
    { size: "small", vcpu: 1, memoryGb: 4 },
    { size: "medium", vcpu: 2, memoryGb: 8 },
    { size: "large", vcpu: 4, memoryGb: 16 },
    { size: "xlarge", vcpu: 8, memoryGb: 32 },
  ],
  luxor: [
    { size: "small", vcpu: 1, memoryGb: 2 },
    { size: "medium", vcpu: 2, memoryGb: 4 },
    { size: "large", vcpu: 4, memoryGb: 8 },
    { size: "xlarge", vcpu: 8, memoryGb: 16 },
  ],
  modal: SANDBOX_SIZES.map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
  // RAM is fixed at 2 GB per vCPU and Hobby rejects 8 vCPUs.
  vercel: (["small", "medium", "large"] as const).map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
  // Sprites pins `max_cpus` and `max_ram_gb`, so every Sandbox Size maps to
  // its own minimum.
  sprites: SANDBOX_SIZES.map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
  // Archil takes any vCPU count from 1 to 32 and memory from 256 MiB up, so
  // every Sandbox Size maps to its own minimum.
  boat: [
    { size: "small", vcpu: 2, memoryGb: 4 },
    { size: "medium", vcpu: 2, memoryGb: 4 },
    { size: "large", vcpu: 4, memoryGb: 8 },
  ],
  archil: SANDBOX_SIZES.map((size) => ({
    size,
    ...SANDBOX_SIZE_MINIMUMS[size],
  })),
};

const SNAPSHOTS: Partial<Record<SandboxSize, string>> = {
  small: "daytona-small",
  medium: "daytona-medium",
  large: "daytona-large",
};

const MEASURE_COMMAND = "nproc; awk '/^MemTotal:/ { print $2 }' /proc/meminfo";
// Docker shares the host kernel, so nproc and MemTotal can report host
// capacity. Modal guests report at least 2 CPUs even under a 1 core limit.
// Read the enforced quota and memory limit from the container.
const CGROUP_MEASURE_COMMAND = `set -eu
if [ -f /sys/fs/cgroup/cpu.max ]; then
  read -r quota period < /sys/fs/cgroup/cpu.max
  read -r memory < /sys/fs/cgroup/memory.max
else
  read -r quota < /sys/fs/cgroup/cpu/cpu.cfs_quota_us
  read -r period < /sys/fs/cgroup/cpu/cpu.cfs_period_us
  read -r memory < /sys/fs/cgroup/memory/memory.limit_in_bytes
fi
echo "$((quota / period))"
echo "$((memory / 1024))"`;
const MEMORY_RESERVE_TOLERANCE = 0.1;
// Vercel allocates and bills a fixed amount of RAM per vCPU. The guest's
// MemTotal reports a little more than that, so the allocation is the catalog
// value and the guest reading is only a note.
const VERCEL_MB_PER_VCPU = 2048;

interface ProbeCandidate {
  size: SandboxSize;
  vcpu: number;
  memoryGb: number;
}

interface ProbeSample extends ProbeCandidate {
  measuredVcpu: number;
  measuredMemoryGb: number;
  rawMemoryGb: number;
  guestVcpu: number;
  guestMemoryGb: number;
  allocationSource:
    "guest" | "daytona-sdk" | "cgroup-limit" | "provider-allocation";
  hourlyUsd: number;
  elapsedSeconds: number;
  mechanism: "adapter" | "resources" | "snapshot";
}

interface ProbeAttempt {
  candidate: ProbeCandidate;
  sample?: ProbeSample;
  failure?: string;
}

interface DaytonaCreateParams {
  name: string;
  snapshot?: string;
  resources?: { cpu: number; memory: number };
  ttlMinutes: number;
  ephemeral: true;
}

interface DaytonaProbeSandbox {
  id: string;
  cpu: number;
  memory: number;
  process: {
    executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
    ): Promise<{ exitCode: number; result?: string }>;
  };
  delete(timeout?: number, wait?: boolean): Promise<void>;
}

interface DaytonaCreateError extends Error {
  sandboxId?: string;
  statusCode?: number;
  code?: string;
}

const ADAPTERS: Record<ProviderId, SandboxProviderAdapter> = {
  daytona: createDaytonaAdapter(),
  blaxel: createBlaxelAdapter(),
  instabox: createInstaboxAdapter(),
  boxd: createBoxdAdapter(),
  luxor: createLuxorAdapter(),
  docker: createDockerAdapter(),
  modal: createModalAdapter(),
  vercel: createVercelAdapter(),
  sprites: createSpritesAdapter(),
  archil: createArchilAdapter(),
  boat: createBoatAdapter(),
  smolmachines: createSmolmachinesAdapter(undefined, undefined, "kubik-probe-"),
};

function today(): string {
  const date = new Date();
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function pricePerHour(
  providerId: ProviderId,
  vcpu: number,
  memoryGb: number,
): number {
  if (providerId === "blaxel") {
    return round(memoryGb * 0.0414, 6);
  }

  const pricing = PROVIDER_CATALOG.find(
    (provider) => provider.id === providerId,
  )!.pricing;
  return round(vcpu * pricing.vcpuHourUsd + memoryGb * pricing.gbHourUsd, 6);
}

function catalogMemoryGb(
  rawMemoryGb: number,
  requestedMemoryGb: number,
): number {
  const nearestNominalGb = Math.round(rawMemoryGb);
  if (
    rawMemoryGb < nearestNominalGb &&
    rawMemoryGb >= nearestNominalGb * (1 - MEMORY_RESERVE_TOLERANCE)
  ) {
    return nearestNominalGb;
  }
  if (
    rawMemoryGb < requestedMemoryGb &&
    rawMemoryGb >= requestedMemoryGb * (1 - MEMORY_RESERVE_TOLERANCE)
  ) {
    return requestedMemoryGb;
  }
  return round(rawMemoryGb, 2);
}

function parseMeasurement(
  output: string,
  candidate: ProbeCandidate,
): Omit<ProbeSample, "elapsedSeconds" | "hourlyUsd" | "mechanism"> {
  const [vcpuText, memoryText] = output.trim().split(/\r?\n/);
  const measuredVcpu = Number(vcpuText);
  const memoryKb = Number(memoryText);
  if (
    !Number.isSafeInteger(measuredVcpu) ||
    measuredVcpu < 1 ||
    !Number.isFinite(memoryKb) ||
    memoryKb <= 0
  ) {
    throw new Error("nproc or MemTotal output was missing or invalid");
  }

  const rawMemoryGb = memoryKb / 1024 / 1024;
  return {
    ...candidate,
    measuredVcpu,
    rawMemoryGb: round(rawMemoryGb, 2),
    measuredMemoryGb: catalogMemoryGb(rawMemoryGb, candidate.memoryGb),
    guestVcpu: measuredVcpu,
    guestMemoryGb: round(rawMemoryGb, 2),
    allocationSource: "guest",
  };
}

function qualifiesForRequest(sample: ProbeSample): boolean {
  const minimum = SANDBOX_SIZE_MINIMUMS[sample.size];
  return (
    sample.measuredVcpu >= minimum.vcpu &&
    sample.measuredMemoryGb >= minimum.memoryGb
  );
}

function errorLabel(error: unknown): string {
  if (!error || typeof error !== "object") return "provider_error";
  const value = error as Record<string, unknown>;
  const code = [value.code, value.name].find(
    (part): part is string =>
      typeof part === "string" && /^[A-Za-z0-9_.-]{1,80}$/.test(part),
  );
  const status = [value.status, value.statusCode, value.httpStatus].find(
    (part): part is number => typeof part === "number" && Number.isFinite(part),
  );
  return `${code ?? "provider_error"}${status ? ` HTTP ${status}` : ""}`;
}

function sanitizeReason(error: unknown): string {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const scrubbed = message
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [redacted]")
    .replace(
      /\b(api[_-]?key|token|secret|password|authorization)(["' ]*[:=]\s*)["']?[^\s"',;]+/gi,
      "$1$2[redacted]",
    )
    .replace(
      /(?<![A-Za-z0-9])(?:kbk|dtn|bl|ibk|bxd|lx|tk|sk|ghp|npm)_[A-Za-z0-9_-]{6,}/g,
      "[redacted]",
    )
    .replace(/(?<![A-Za-z0-9])(?:ak|as)-[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 300)}...` : scrubbed;
}

function isSizeSpecificRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  const details = [value.code, value.name, value.message]
    .filter((part): part is string => typeof part === "string")
    .join(" ");
  return /spec_not_allowed|size.{0,32}(?:not allowed|not offered|unsupported)|(?:not allowed|not offered|unsupported).{0,32}size/i.test(
    details,
  );
}

function requiredCredentials(providerId: ProviderId): string[] {
  switch (providerId) {
    case "docker":
      return ["KUBIK_DOCKER_ENABLED=1"];
    case "daytona":
      return [
        "DAYTONA_API_KEY (or DAYTONA_JWT_TOKEN + DAYTONA_ORGANIZATION_ID)",
      ];
    case "blaxel":
      return ["BL_API_KEY", "BL_WORKSPACE"];
    case "instabox":
      return ["INSTABOX_API_KEY"];
    case "boxd":
      return ["BOXD_API_KEY"];
    case "luxor":
      return ["LUXOR_API_KEY"];
    case "modal":
      return ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET"];
    case "vercel":
      return ["VERCEL_TOKEN", "VERCEL_TEAM_ID", "VERCEL_PROJECT_ID"];
    case "sprites":
      return ["SPRITES_TOKEN"];
    case "boat":
      return ["BOAT_API_KEY"];
    case "smolmachines":
      return ["SMOL_CLOUD_TOKEN"];
    case "archil":
      return ["ARCHIL_API_KEY", "ARCHIL_REGION"];
  }
}

function createEntryForSize(
  providerId: ProviderId,
  size: SandboxSize,
  samples: ProbeSample[],
  probedAt: string,
): SizeTableEntry | undefined {
  const minimum = SANDBOX_SIZE_MINIMUMS[size];
  const matching = samples
    .filter(
      (sample) =>
        sample.measuredVcpu >= minimum.vcpu &&
        sample.measuredMemoryGb >= minimum.memoryGb,
    )
    .sort(
      (left, right) =>
        left.measuredVcpu - right.measuredVcpu ||
        left.measuredMemoryGb - right.measuredMemoryGb,
    )[0];
  if (!matching) return undefined;

  return {
    vcpu: matching.measuredVcpu,
    memoryGb: matching.measuredMemoryGb,
    hourlyUsd: pricePerHour(
      providerId,
      matching.measuredVcpu,
      matching.measuredMemoryGb,
    ),
    probedAt,
  };
}

function formatSize(vcpu: number, memoryGb: number): string {
  return `${vcpu} vCPU / ${memoryGb.toFixed(2)} GiB`;
}

function printReport(
  providerId: ProviderId,
  probedAt: string,
  candidates: ProbeCandidate[],
  attempts: ProbeAttempt[],
  samples: ProbeSample[],
  stopReason: string | undefined,
  missingCredentials: string[] = [],
): void {
  console.log(`\n${providerId} live size probe (${probedAt})`);
  if (missingCredentials.length > 0) {
    console.log(`Credentials missing: ${missingCredentials.join(", ")}`);
  }
  if (stopReason) console.log(`Probe stopped: ${stopReason}`);
  if (attempts.length > 0) {
    console.log("\nMeasured samples:");
    console.log(
      "| Requested | Measured | Method | Estimated USD/h | Seconds | Result |",
    );
    console.log("| --- | --- | --- | ---: | ---: | --- |");
    for (const attempt of attempts) {
      if (!attempt.sample) {
        console.log(
          `| ${attempt.candidate.size} (${attempt.candidate.vcpu}/${attempt.candidate.memoryGb}) | - | - | - | - | unsupported: ${attempt.failure ?? "not measured"} |`,
        );
        continue;
      }
      const sample = attempt.sample;
      const reserveAccepted =
        sample.allocationSource === "guest" &&
        sample.rawMemoryGb < sample.measuredMemoryGb &&
        sample.rawMemoryGb >=
          sample.measuredMemoryGb * (1 - MEMORY_RESERVE_TOLERANCE);
      const sourceNote =
        providerId === "docker"
          ? "container cgroup limits"
          : sample.allocationSource === "cgroup-limit"
            ? `enforced cgroup limits; guest reports ${sample.guestVcpu} / ${sample.guestMemoryGb.toFixed(2)} GiB`
            : sample.allocationSource === "daytona-sdk"
              ? `daytona API allocation; guest reports ${sample.guestVcpu} / ${sample.guestMemoryGb.toFixed(2)} GiB`
              : sample.allocationSource === "provider-allocation"
                ? `Provider allocation of ${VERCEL_MB_PER_VCPU} MB per vCPU; guest reports ${sample.guestVcpu} / ${sample.guestMemoryGb.toFixed(2)} GiB`
                : reserveAccepted
                  ? `guest MemTotal ${sample.rawMemoryGb.toFixed(2)} GiB, reserve accepted`
                  : "guest nproc / MemTotal";
      console.log(
        `| ${sample.size} (${sample.vcpu}/${sample.memoryGb}) | ${formatSize(sample.measuredVcpu, sample.measuredMemoryGb)} | ${sample.mechanism}; ${sourceNote} | ${sample.hourlyUsd.toFixed(6)} | ${sample.elapsedSeconds.toFixed(1)} | ${qualifiesForRequest(sample) ? "meets minimum" : "below requested minimum"} |`,
      );
    }
  }

  console.log("\nCatalog entries:");
  console.log("| Sandbox Size | vCPU / GiB | USD/h | probedAt | Result |");
  console.log("| --- | ---: | ---: | --- | --- |");
  let totalEstimatedUsd = 0;
  for (const attempt of attempts) {
    if (attempt.sample) {
      totalEstimatedUsd +=
        (attempt.sample.hourlyUsd * attempt.sample.elapsedSeconds) / 3600;
    }
  }
  for (const size of SANDBOX_SIZES) {
    const entry = createEntryForSize(providerId, size, samples, probedAt);
    const candidate = candidates.find((item) => item.size === size);
    let reason = "not probed for this Provider";
    if (entry) {
      console.log(
        `| ${size} | ${entry.vcpu} / ${entry.memoryGb} | ${entry.hourlyUsd.toFixed(6)} | ${entry.probedAt} | measured |`,
      );
      continue;
    }
    if (missingCredentials.length > 0) {
      reason = "missing credentials";
    } else if (
      candidate &&
      attempts.some((attempt) => attempt.candidate.size === size)
    ) {
      reason =
        attempts.findLast((attempt) => attempt.candidate.size === size)
          ?.failure ?? "measurement did not meet the minimum";
    } else if (stopReason && candidate) {
      reason = "not measured after the Provider probe stopped";
    } else if (candidate) {
      reason = "not requested in this invocation";
    }
    console.log(`| ${size} | - | - | - | unsupported: ${reason} |`);
  }
  console.log(
    `Estimated probe spend: $${totalEstimatedUsd.toFixed(4)} (usage-based estimate)`,
  );
}

async function measureWithAdapter(
  providerId: ProviderId,
  adapter: SandboxProviderAdapter,
  candidate: ProbeCandidate,
  probedAt: string,
): Promise<ProbeSample> {
  const startedAt = Date.now();
  let handle: Awaited<ReturnType<SandboxProviderAdapter["create"]>> | undefined;
  let values: ReturnType<typeof parseMeasurement> | undefined;
  try {
    handle = await adapter.create({
      runId: `probe-${providerId}-${candidate.size}-${Date.now()}`,
      attemptNumber: 1,
      timeoutSeconds: 60,
      size: {
        vcpu: candidate.vcpu,
        memoryGb: candidate.memoryGb,
        hourlyUsd: 0,
        probedAt,
      },
    });
    const result = await handle.exec(
      providerId === "docker"
        ? CGROUP_MEASURE_COMMAND
        : providerId === "modal"
          ? `${CGROUP_MEASURE_COMMAND}\n${MEASURE_COMMAND}`
          : MEASURE_COMMAND,
      { timeoutSeconds: 30 },
    );
    if (result.exitCode !== 0) {
      throw new Error(`measurement command exited ${result.exitCode}`);
    }
    values = parseMeasurement(result.stdout, candidate);
    if (providerId === "modal") {
      // Lines 3 and 4 are what the guest itself reports.
      const guest = parseMeasurement(
        result.stdout.trim().split(/\r?\n/).slice(2).join("\n"),
        candidate,
      );
      values = {
        ...values,
        guestVcpu: guest.guestVcpu,
        guestMemoryGb: guest.guestMemoryGb,
        allocationSource: "cgroup-limit",
      };
    }
    if (providerId === "vercel") {
      values = {
        ...values,
        measuredMemoryGb: catalogMemoryGb(
          (values.measuredVcpu * VERCEL_MB_PER_VCPU) / 1024,
          candidate.memoryGb,
        ),
        allocationSource: "provider-allocation",
      };
    }
  } finally {
    if (handle) {
      try {
        if (adapter.killByRef) await adapter.killByRef(handle.nativeId);
        else await handle.kill();
      } catch (cleanupError) {
        // Log the sanitized label only so cleanup never masks the measurement error.
        console.error(
          `[probe-sizes] Cleanup failed for ${providerId} ${candidate.size} (${errorLabel(cleanupError)}).`,
        );
      }
    }
  }

  if (!values) throw new Error("measurement returned no values");
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  return {
    ...values,
    hourlyUsd: pricePerHour(
      providerId,
      values.measuredVcpu,
      values.measuredMemoryGb,
    ),
    elapsedSeconds,
    mechanism: "adapter",
  };
}

function daytonaConfig(): DaytonaConfig | null {
  const apiKey = process.env.DAYTONA_API_KEY?.trim();
  const jwtToken = process.env.DAYTONA_JWT_TOKEN?.trim();
  const organizationId = process.env.DAYTONA_ORGANIZATION_ID?.trim();
  if (!apiKey && !(jwtToken && organizationId)) return null;

  return {
    ...(apiKey ? { apiKey } : { jwtToken, organizationId }),
    ...(process.env.DAYTONA_API_URL?.trim()
      ? { apiUrl: process.env.DAYTONA_API_URL.trim() }
      : {}),
    ...(process.env.DAYTONA_TARGET?.trim()
      ? { target: process.env.DAYTONA_TARGET.trim() }
      : {}),
  };
}

function errorSandboxRef(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const sandboxId = (error as DaytonaCreateError).sandboxId;
  return typeof sandboxId === "string" && sandboxId.trim()
    ? sandboxId.trim()
    : undefined;
}

function isDaytonaResourceRejection(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as Record<string, unknown>;
  return value.name === "DaytonaValidationError" && value.statusCode === 400;
}

async function measureDaytona(
  candidate: ProbeCandidate,
  config: DaytonaConfig,
  mechanism: "resources" | "snapshot",
): Promise<ProbeSample> {
  const startedAt = Date.now();
  const daytona = new Daytona(config);
  let sandbox: DaytonaProbeSandbox | undefined;
  let sandboxRef: string | undefined;
  let values: ReturnType<typeof parseMeasurement> | undefined;

  // The installed SDK forwards resources on create() at runtime, though its overload types only it on image creates.
  const create = daytona.create.bind(daytona) as unknown as (
    params: DaytonaCreateParams,
    options?: { timeout?: number },
  ) => Promise<DaytonaProbeSandbox>;

  try {
    sandbox = await create(
      {
        name: `kubik-probe-${candidate.size}-${Date.now()}`,
        ...(mechanism === "resources"
          ? {
              resources: {
                cpu: candidate.vcpu,
                memory: candidate.memoryGb,
              },
            }
          : { snapshot: SNAPSHOTS[candidate.size] }),
        ttlMinutes: 2,
        ephemeral: true,
      },
      { timeout: 60 },
    );
    sandboxRef = sandbox.id;
    const result = await sandbox.process.executeCommand(
      MEASURE_COMMAND,
      undefined,
      undefined,
      30,
    );
    if (result.exitCode !== 0) {
      throw new Error(`measurement command exited ${result.exitCode}`);
    }
    const guestValues = parseMeasurement(result.result ?? "", candidate);
    if (
      !Number.isFinite(sandbox.cpu) ||
      sandbox.cpu < 1 ||
      !Number.isFinite(sandbox.memory) ||
      sandbox.memory <= 0
    ) {
      throw new Error("Daytona allocation metadata was missing or invalid");
    }
    values = {
      ...guestValues,
      measuredVcpu: sandbox.cpu,
      measuredMemoryGb: catalogMemoryGb(sandbox.memory, candidate.memoryGb),
      allocationSource: "daytona-sdk",
    };
  } catch (error) {
    sandboxRef ??= errorSandboxRef(error);
    throw error;
  } finally {
    try {
      if (sandbox) {
        await sandbox.delete();
      } else if (sandboxRef) {
        const exactSandbox = (await daytona.get(
          sandboxRef,
        )) as unknown as DaytonaProbeSandbox;
        await exactSandbox.delete();
      }
    } finally {
      const dispose = (
        daytona as unknown as {
          [Symbol.asyncDispose]?: () => Promise<void>;
        }
      )[Symbol.asyncDispose];
      if (dispose) await dispose.call(daytona);
    }
  }

  if (!values) throw new Error("measurement returned no values");
  const elapsedSeconds = (Date.now() - startedAt) / 1000;
  return {
    ...values,
    hourlyUsd: pricePerHour(
      "daytona",
      values.measuredVcpu,
      values.measuredMemoryGb,
    ),
    elapsedSeconds,
    mechanism,
  };
}

async function probeDaytona(candidates: ProbeCandidate[]): Promise<{
  attempts: ProbeAttempt[];
  samples: ProbeSample[];
  stopReason?: string;
}> {
  const config = daytonaConfig();
  if (!config) {
    return {
      attempts: [],
      samples: [],
      stopReason:
        "missing DAYTONA_API_KEY or DAYTONA_JWT_TOKEN + DAYTONA_ORGANIZATION_ID",
    };
  }

  const attempts: ProbeAttempt[] = [];
  const samples: ProbeSample[] = [];
  let mechanism: "resources" | "snapshot" = "resources";
  for (const candidate of candidates) {
    try {
      let sample: ProbeSample;
      try {
        sample = await measureDaytona(candidate, config, mechanism);
      } catch (error) {
        if (
          mechanism !== "resources" ||
          samples.length > 0 ||
          !isDaytonaResourceRejection(error)
        ) {
          throw error;
        }
        attempts.push({
          candidate,
          failure:
            "create-time resources rejected (HTTP 400); trying named snapshot",
        });
        mechanism = "snapshot";
        sample = await measureDaytona(candidate, config, mechanism);
      }
      if (
        !qualifiesForRequest(sample) &&
        mechanism === "resources" &&
        samples.length === 0
      ) {
        attempts.push({ candidate, sample });
        const snapshotName = SNAPSHOTS[candidate.size];
        if (!snapshotName) {
          return {
            attempts,
            samples,
            stopReason:
              "resource allocation missed the minimum and no named snapshot exists",
          };
        }
        mechanism = "snapshot";
        sample = await measureDaytona(candidate, config, mechanism);
      }
      attempts.push({
        candidate,
        sample,
        ...(!qualifiesForRequest(sample)
          ? { failure: "measured resources are below the requested minimum" }
          : {}),
      });
      samples.push(sample);
      if (!qualifiesForRequest(sample)) {
        if (mechanism === "snapshot") continue;
        return {
          attempts,
          samples,
          stopReason:
            "the selected create mechanism did not meet the requested minimum",
        };
      }
    } catch (error) {
      const failure = errorLabel(error);
      attempts.push({ candidate, failure });
      return {
        attempts,
        samples,
        stopReason: `${candidate.size} failed (${failure}); later Daytona sizes were not retried`,
      };
    }
  }
  return { attempts, samples };
}

async function probeAdapter(
  providerId: ProviderId,
  adapter: SandboxProviderAdapter,
  candidates: ProbeCandidate[],
  probedAt: string,
): Promise<{
  attempts: ProbeAttempt[];
  samples: ProbeSample[];
  stopReason?: string;
}> {
  const attempts: ProbeAttempt[] = [];
  const samples: ProbeSample[] = [];
  for (const candidate of candidates) {
    try {
      const sample = await measureWithAdapter(
        providerId,
        adapter,
        candidate,
        probedAt,
      );
      attempts.push({ candidate, sample });
      samples.push(sample);
    } catch (error) {
      const failure = errorLabel(error);
      attempts.push({ candidate, failure });
      if (isSizeSpecificRejection(error)) continue;
      return {
        attempts,
        samples,
        stopReason: `${candidate.size} failed (${failure}); later sizes were not retried`,
      };
    }
  }
  return { attempts, samples };
}

async function probeImage(
  providerId: ProviderId,
  image: string,
): Promise<boolean> {
  const adapter = ADAPTERS[providerId];
  const probedAt = today();
  console.log(`\n${providerId} live image probe (${probedAt})`);
  console.log(`Image: ${image}`);
  const parsed = parseCustomImageRef(image);
  if (!parsed.ok) {
    console.log(`Result: FAIL (invalid image reference: ${parsed.message})`);
    return false;
  }
  const credentialsConfigured =
    providerId === "daytona" ? daytonaConfig() !== null : adapter.configured();
  if (!credentialsConfigured) {
    console.log(
      `Result: SKIPPED (credentials missing: ${requiredCredentials(providerId).join(", ")})`,
    );
    return false;
  }
  if (!adapter.createSessionSandbox) {
    console.log("Result: FAIL (adapter has no Session create)");
    return false;
  }

  const startedAt = Date.now();
  let handle:
    | Awaited<
        ReturnType<NonNullable<SandboxProviderAdapter["createSessionSandbox"]>>
      >
    | undefined;
  let passed = false;
  try {
    handle = await adapter.createSessionSandbox({
      sessionId: `probe-image-${providerId}-${Date.now()}`,
      ttlSeconds: 600,
      maxTtlSeconds: 600,
      attemptNumber: 1,
      image,
    });
    const bootSeconds = (Date.now() - startedAt) / 1000;
    const result = await handle.exec(REQUIRED_SESSION_TOOLS_CHECK_COMMAND, {
      timeoutSeconds: 30,
    });
    const missing = parseMissingSessionTools(result.stdout);
    const found = REQUIRED_SESSION_TOOLS.filter(
      (tool) => !missing.includes(tool),
    );
    passed = result.exitCode === 0 && missing.length === 0;
    const osRelease = await handle.exec("cat /etc/os-release | head -n 2", {
      timeoutSeconds: 30,
    });
    console.log(
      `OS release: ${osRelease.stdout.trim().replace(/\r?\n/g, " | ") || "unavailable"}`,
    );
    if (/bun/i.test(image)) {
      const bun = await handle.exec("bun --version", { timeoutSeconds: 30 });
      console.log(
        `bun --version: ${bun.exitCode === 0 ? bun.stdout.trim() : `FAILED (exit ${bun.exitCode})`}`,
      );
    }
    console.log(`Boot seconds: ${bootSeconds.toFixed(1)}`);
    if (bootSeconds > 90) console.log("Note: boot took longer than 90 s");
    console.log(`Tool check exit code: ${result.exitCode}`);
    console.log(`Tools found: ${found.join(", ") || "none"}`);
    console.log(`Tools missing: ${missing.join(", ") || "none"}`);
    console.log(`Result: ${passed ? "PASS" : "FAIL"}`);
  } catch (error) {
    const elapsed = (Date.now() - startedAt) / 1000;
    console.log(`Elapsed seconds: ${elapsed.toFixed(1)}`);
    console.log(`Result: FAIL (${errorLabel(error)})`);
    console.log(`Reason: ${sanitizeReason(error) || "no message"}`);
  } finally {
    if (handle) {
      try {
        if (adapter.killByRef) await adapter.killByRef(handle.nativeId);
        else await handle.kill();
        console.log("Teardown: killed by exact ref");
      } catch (cleanupError) {
        console.error(
          `[probe-sizes] Cleanup failed for ${providerId} (${errorLabel(cleanupError)}).`,
        );
      }
      await handle.dispose?.().catch(() => {});
    }
  }
  return passed;
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const imageFlag = rawArgs.indexOf("--image");
  if (imageFlag !== -1) {
    const providerArg = rawArgs[0];
    const image = rawArgs[imageFlag + 1];
    if (
      !providerArg ||
      !PROVIDERS.includes(providerArg as ProviderId) ||
      !image
    ) {
      console.error(
        `Usage: bun --env-file=.env.convex scripts/probe-sizes.ts <${PROVIDERS.join("|")}> --image <ref>`,
      );
      process.exitCode = 1;
      return;
    }
    const passed = await probeImage(providerArg as ProviderId, image);
    if (!passed) process.exitCode = 1;
    return;
  }
  const [providerArg, ...sizeArgs] = process.argv.slice(2);
  if (!providerArg || !PROVIDERS.includes(providerArg as ProviderId)) {
    console.error(
      `Usage: bun --env-file=.env.convex scripts/probe-sizes.ts <${PROVIDERS.join("|")}> [${SANDBOX_SIZES.join("|")}]`,
    );
    process.exitCode = 1;
    return;
  }

  const providerId = providerArg as ProviderId;
  const candidates = CANDIDATES[providerId];
  const requestedSizes = sizeArgs.length
    ? new Set(
        sizeArgs.filter((size): size is SandboxSize =>
          SANDBOX_SIZES.includes(size as SandboxSize),
        ),
      )
    : new Set(candidates.map((candidate) => candidate.size));
  const invalidSizes = sizeArgs.filter(
    (size) => !SANDBOX_SIZES.includes(size as SandboxSize),
  );
  if (invalidSizes.length > 0) {
    console.error(`Unknown size value(s): ${invalidSizes.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  const selectedCandidates = candidates.filter((candidate) =>
    requestedSizes.has(candidate.size),
  );
  const probedAt = today();
  const credentialsConfigured =
    providerId === "daytona"
      ? daytonaConfig() !== null
      : ADAPTERS[providerId].configured();
  if (!credentialsConfigured) {
    printReport(
      providerId,
      probedAt,
      selectedCandidates,
      [],
      [],
      undefined,
      requiredCredentials(providerId),
    );
    return;
  }

  const report =
    providerId === "daytona"
      ? await probeDaytona(selectedCandidates)
      : await probeAdapter(
          providerId,
          ADAPTERS[providerId],
          selectedCandidates,
          probedAt,
        );
  printReport(
    providerId,
    probedAt,
    selectedCandidates,
    report.attempts,
    report.samples,
    report.stopReason,
  );
}

main().catch((error: unknown) => {
  console.error(`[probe-sizes] Failed (${errorLabel(error)}).`);
  process.exitCode = 1;
});
