# kubik-sdk

Unified cloud sandbox router, parallel provider race runner, and 1h+ stateful session SDK across [Daytona](https://daytona.io/), [Blaxel](https://blaxel.ai/), [InstaBox](https://instabox.sh/), and [Boxd](https://boxd.sh/).

Use `createKubikClient(...)` in either mode with the exact same interface:

- **Standalone mode (no Convex required):** Omit `baseUrl` and `apiKey` to route, race, and manage stateful sessions directly in-process using your provider credentials or environment variables.
- **Remote mode (Convex control plane):** Pass `baseUrl` and `apiKey` for a zero-dependency HTTPS client backed by Kubik's Convex control plane (shared Mission Control UI, durable TTL reapers, budgets, and cross-process `sessions.attach()`).

## Installation

```bash
npm install kubik-sdk
# or
bun add kubik-sdk
```

In **Remote mode**, no extra packages are needed, and browser or edge workers can import from `kubik-sdk/remote` to exclude standalone adapter code from their bundle. In **Standalone mode** (import from `kubik-sdk` or `kubik-sdk/standalone`), install the official SDK(s) for the cloud providers you enable:

```bash
npm install @daytonaio/sdk @blaxel/core @insforge/instabox-sdk @boxd-sh/sdk
```

## Quick Start: Standalone Mode (No Convex)

Set provider keys in the environment (`DAYTONA_API_KEY`, `BL_API_KEY` + `BL_WORKSPACE`, `INSTABOX_API_KEY`, `BOXD_API_KEY`) or pass them via `credentials`:

```ts
import { createKubikClient } from "kubik-sdk";

const kubik = createKubikClient({
  policy: { strategy: "fastest" }, // "fastest" | "cheapest" | "failover_chain"
  credentials: {
    daytonaApiKey: process.env.DAYTONA_API_KEY,
    instaboxApiKey: process.env.INSTABOX_API_KEY,
  },
});

const preview = await kubik.routePreview();
console.log("Selected:", preview.providerId, preview.reason);

const run = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(run.run.status, run.run.costUsd);
```

## Quick Start: Remote Mode (Convex)

```ts
import { createKubikClient } from "kubik-sdk";

const kubik = createKubikClient({
  baseUrl: process.env.KUBIK_HTTP_URL!,
  apiKey: process.env.KUBIK_API_KEY!,
});
```

Outside loopback hosts (`localhost`, `127.0.0.1`, `::1`), remote mode requires `https://` and sends `redirect: "error"` on every request so Bearer and `X-Kubik-*` BYOK headers never leak across redirects.

## Stateful Sessions, Files & Parallel Races

> Write session files and working directories under `/tmp/...` (for example `/tmp/app`), because providers such as InstaBox run sandboxes as non-root `uid=1000(user)`.

```ts
// Auto-closes remote sandboxes on block exit via Symbol.asyncDispose
await using session = await kubik.sessions.create({
  policy: "cheapest",
  ttlSeconds: 3600,
});

await session.files.write("/tmp/input.json", JSON.stringify({ hello: "kubik" }));
const fg = await session.exec("cat /tmp/input.json");
console.log(fg.stdout);

const cmd = await session.startCommand("python3 -u -c 'import time; print(1); time.sleep(2); print(2)'");
const done = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(done.command.status, done.command.exitCode);

// Side-by-side race across 2 to 4 providers
const race = await kubik.race({
  command: "uname -a",
  providers: ["daytona", "instabox"],
});
const summary = await kubik.getRace(race.raceId);
console.log("Fastest:", summary.fastestProviderId, "Cheapest:", summary.cheapestProviderId);
```

## Routing Policies & Failover

- **`fastest`:** Ranks configured, non-cooldown providers by lowest rolling `bootMs + execMs`.
- **`cheapest`:** Picks the lowest hourly rate, breaking ties within a 10% price band by speed.
- **`failover_chain`:** Boots candidates in your `chain` order with a `quickFallbackMs` stall deadline (default `2000ms`), tearing down late boots cleanly.
- **Error boundaries:** Only `infra` errors during boot trigger failover and count toward the 60s Cooldown (after 2 consecutive infra failures). `setup` errors and non-zero `command` exits fail immediately without re-running on another provider.

## Typed Error Handling

```ts
import { KubikError } from "kubik-sdk";

try {
  await kubik.run({ command: "echo ok" });
} catch (error) {
  if (error instanceof KubikError) {
    console.error(error.status, error.code, error.retryable, error.message);
  }
}
```

## License

Apache-2.0
