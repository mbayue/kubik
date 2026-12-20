// Measures time to first token per Nebius model, so Run Explanation timeouts
// cite a real sample. Run: bun --env-file=.env.convex run scripts/probe-nebius.ts
// Optional: PROBE_CALLS (default 6), PROBE_DEADLINE_MS (default 20000).
// Kept standalone: importing convex/explanations pulls Convex DOM types into
// the scripts tsconfig.
const NEBIUS_CHAT_COMPLETIONS_URL =
  "https://api.tokenfactory.nebius.com/v1/chat/completions";

const MODELS: Array<{ model: string; extra: Record<string, unknown> }> = [
  {
    model: "nvidia/Nemotron-3_5-Lightning",
    extra: { reasoning_effort: "none" },
  },
  { model: "openai/gpt-oss-120b", extra: { reasoning_effort: "low" } },
];

type CallResult = { ttftMs: number | null };

async function firstTokenMs(
  apiKey: string,
  model: string,
  extra: Record<string, unknown>,
  call: number,
  deadlineMs: number,
): Promise<CallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  const startedAt = performance.now();
  try {
    const response = await fetch(NEBIUS_CHAT_COMPLETIONS_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [
          {
            role: "user",
            content: `Say "ok ${call}" and one short sentence about sandboxes.`,
          },
        ],
        max_tokens: 60,
        stream: true,
        ...extra,
      }),
    });
    if (!response.ok || !response.body) {
      console.log(`[probe:nebius] ${model}: HTTP ${response.status}`);
      return { ttftMs: null };
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { ttftMs: null };
      if (/"content":"[^"]/.test(decoder.decode(value, { stream: true }))) {
        return { ttftMs: Math.round(performance.now() - startedAt) };
      }
    }
  } catch {
    return { ttftMs: null };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function main() {
  const apiKey = process.env.NEBIUS_API_KEY?.trim();
  if (!apiKey) {
    console.log("[probe:nebius] Skipped: NEBIUS_API_KEY is not set.");
    return;
  }
  const calls = Number(process.env.PROBE_CALLS ?? 6);
  const deadlineMs = Number(process.env.PROBE_DEADLINE_MS ?? 20_000);
  console.log(
    `[probe:nebius] ${new Date().toISOString()}, ${calls} calls per model, ${deadlineMs} ms deadline`,
  );
  for (const { model, extra } of MODELS) {
    const ttfts: number[] = [];
    let stalls = 0;
    for (let call = 0; call < calls; call++) {
      const { ttftMs } = await firstTokenMs(
        apiKey,
        model,
        extra,
        call,
        deadlineMs,
      );
      if (ttftMs === null) stalls++;
      else ttfts.push(ttftMs);
    }
    ttfts.sort((a, b) => a - b);
    console.log(JSON.stringify({ model, calls, stalls, ttftMs: ttfts }));
  }
}

main().catch((error: unknown) => {
  console.error("[probe:nebius] Failed:", error);
  process.exit(1);
});
