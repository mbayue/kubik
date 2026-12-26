import { env } from "../_generated/server";

export const NEBIUS_CHAT_COMPLETIONS_URL =
  "https://api.tokenfactory.nebius.com/v1/chat/completions";
export const NEBIUS_TIMEOUT_MS = 20_000;
/**
 * A request with no content after this long is aborted and retried once, on
 * NEBIUS_FALLBACK_MODEL_ID when set.
 */
export const NEBIUS_FIRST_TOKEN_TIMEOUT_MS = 4_000;
export const STREAM_FLUSH_INTERVAL_MS = 200;
export const MAX_EXPLANATION_CHARS = 4_000;

type TokenPrice = { inputPerMillionUsd: number; outputPerMillionUsd: number };

const MODEL_PRICES: Record<string, TokenPrice> = {
  "nvidia/Nemotron-3_5-Lightning": {
    inputPerMillionUsd: 0.06,
    outputPerMillionUsd: 0.24,
  },
  "openai/gpt-oss-120b": {
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.6,
  },
};

/**
 * Reasoning models spend `max_tokens` on hidden reasoning unless told not to,
 * and each takes a different lowest setting. Other models get no field.
 */
const MODEL_REASONING_EFFORT: Record<string, string> = {
  "nvidia/Nemotron-3_5-Lightning": "none",
  "openai/gpt-oss-120b": "low",
};

/** Deliberately high so an unpriced model trips the USD cap early, not late. */
const FALLBACK_PRICE: TokenPrice = {
  inputPerMillionUsd: 1.0,
  outputPerMillionUsd: 3.0,
};

export function explanationCostUsd(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const price = MODEL_PRICES[model] ?? FALLBACK_PRICE;
  const cost =
    (promptTokens * price.inputPerMillionUsd +
      completionTokens * price.outputPerMillionUsd) /
    1_000_000;
  return Number(cost.toFixed(8));
}

/**
 * The Nebius model id when Run Explanations are configured (key and model both
 * set), else null. Lets public functions check configuration and record the
 * model without loading the API key.
 */
export function getNebiusModelId(): string | null {
  const model = env.NEBIUS_MODEL_ID?.trim();
  if (!model || !env.NEBIUS_API_KEY?.trim()) return null;
  return model;
}

export type NebiusConfig = {
  apiKey: string;
  model: string;
  /** Model for the one retry after a first-token stall; null retries `model`. */
  fallbackModel: string | null;
};

/** Shared Nebius credentials for the call itself, or null when not configured. */
export function getNebiusConfig(): NebiusConfig | null {
  const model = getNebiusModelId();
  const apiKey = env.NEBIUS_API_KEY?.trim();
  if (!model || !apiKey) return null;
  const fallbackModel = env.NEBIUS_FALLBACK_MODEL_ID?.trim() || null;
  return { apiKey, model, fallbackModel };
}

/** Conservative token estimate (4 chars/token) used when a failed stream omits usage. */
function estimateTokensFromChars(chars: number): number {
  if (chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 4));
}

/** A Nebius failure with a message that is safe to store and show. */
export class NebiusCallError extends Error {
  /** Estimated or reported USD spend incurred by dispatched attempt(s) before failing. */
  readonly incurredCostUsd: number;

  constructor(message: string, incurredCostUsd = 0) {
    super(message);
    this.name = "NebiusCallError";
    this.incurredCostUsd = incurredCostUsd;
  }
}

export type NebiusStreamResult = {
  text: string;
  /** The model Nebius reports for the answering request, for the badge. */
  model: string;
  /**
   * The model id sent in the answering request, for the price table. Nebius
   * bills the requested model, and its echoed name may not match a price key.
   */
  requestedModel: string;
  ttftMs: number;
  tokensPerSecond: number;
  promptTokens: number;
  completionTokens: number;
  /** Estimated USD spend from any abandoned earlier stall attempt on this call. */
  priorAttemptsCostUsd: number;
};

type StreamChunk = {
  model?: unknown;
  error?: unknown;
  choices?: Array<{ delta?: { content?: unknown } }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } | null;
};

/**
 * Streams one chat completion from Nebius Token Factory. Calls `onText` with
 * the accumulated text at most every STREAM_FLUSH_INTERVAL_MS, and measures
 * time to first token and tokens per second from the real stream and `usage`.
 *
 * If no content arrives within NEBIUS_FIRST_TOKEN_TIMEOUT_MS the request is
 * aborted and retried once, on `fallbackModel` when given, else on `model`.
 * Both requests share the NEBIUS_TIMEOUT_MS budget, and a request that has
 * streamed any content is never retried.
 */
export async function streamNebiusChat(args: {
  apiKey: string;
  model: string;
  fallbackModel?: string | null;
  system: string;
  user: string;
  onText: (text: string) => Promise<unknown>;
}): Promise<NebiusStreamResult> {
  const budget = new AbortController();
  const budgetTimer = setTimeout(() => budget.abort(), NEBIUS_TIMEOUT_MS);
  try {
    try {
      return await streamNebiusRequest(args, args.model, budget.signal);
    } catch (error) {
      if (!(error instanceof NebiusStallError) || budget.signal.aborted) {
        throw error;
      }
      const firstAttemptCost = error.incurredCostUsd;
      const retryModel = args.fallbackModel || args.model;
      try {
        const retryResult = await streamNebiusRequest(
          args,
          retryModel,
          budget.signal,
        );
        return {
          ...retryResult,
          priorAttemptsCostUsd: Number(
            (retryResult.priorAttemptsCostUsd + firstAttemptCost).toFixed(8),
          ),
        };
      } catch (retryError) {
        if (retryError instanceof NebiusStallError) {
          throw new NebiusCallError(
            `Nebius did not start answering on two tries (${NEBIUS_FIRST_TOKEN_TIMEOUT_MS / 1000} s each)`,
            Number((firstAttemptCost + retryError.incurredCostUsd).toFixed(8)),
          );
        }
        if (retryError instanceof NebiusCallError) {
          throw new NebiusCallError(
            retryError.message,
            Number((firstAttemptCost + retryError.incurredCostUsd).toFixed(8)),
          );
        }
        throw retryError;
      }
    }
  } finally {
    clearTimeout(budgetTimer);
  }
}

/** No content arrived within NEBIUS_FIRST_TOKEN_TIMEOUT_MS; safe to retry. */
class NebiusStallError extends NebiusCallError {
  constructor(incurredCostUsd = 0) {
    super(
      `Nebius did not start answering within ${NEBIUS_FIRST_TOKEN_TIMEOUT_MS / 1000} s`,
      incurredCostUsd,
    );
    this.name = "NebiusStallError";
  }
}

async function streamNebiusRequest(
  args: Parameters<typeof streamNebiusChat>[0],
  model: string,
  budget: AbortSignal,
): Promise<NebiusStreamResult> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  budget.addEventListener("abort", abort);
  if (budget.aborted) abort();
  let stalled = false;
  const stallTimer = setTimeout(() => {
    stalled = true;
    controller.abort();
  }, NEBIUS_FIRST_TOKEN_TIMEOUT_MS);
  const startedAt = Date.now();

  // One mutable record so assignments inside `handleData` are not narrowed away.
  const state: {
    text: string;
    flushedText: string;
    lastFlushAt: number;
    firstTokenAt: number | null;
    endedAt: number | null;
    model: string;
    promptTokens: number | null;
    completionTokens: number | null;
  } = {
    text: "",
    flushedText: "",
    lastFlushAt: startedAt,
    firstTokenAt: null,
    endedAt: null,
    model,
    promptTokens: null,
    completionTokens: null,
  };

  const promptChars = args.system.length + args.user.length;
  const computeIncurredCost = (): number => {
    if (state.promptTokens !== null && state.completionTokens !== null) {
      return explanationCostUsd(
        model,
        state.promptTokens,
        state.completionTokens,
      );
    }
    return explanationCostUsd(
      model,
      estimateTokensFromChars(promptChars),
      estimateTokensFromChars(state.text.length),
    );
  };

  const handleData = async (data: string): Promise<boolean> => {
    if (data === "[DONE]") return true;
    let chunk: StreamChunk;
    try {
      chunk = JSON.parse(data) as StreamChunk;
    } catch {
      return false;
    }
    if (chunk.error) {
      throw new NebiusCallError(
        "Nebius reported an error mid-stream",
        computeIncurredCost(),
      );
    }
    if (typeof chunk.model === "string" && chunk.model) {
      state.model = chunk.model;
    }
    const content = chunk.choices?.[0]?.delta?.content;
    if (typeof content === "string" && content.length > 0) {
      const now = Date.now();
      if (state.firstTokenAt === null) {
        state.firstTokenAt = now;
        clearTimeout(stallTimer);
      }
      state.text = (state.text + content).slice(0, MAX_EXPLANATION_CHARS);
      if (
        now - state.lastFlushAt >= STREAM_FLUSH_INTERVAL_MS &&
        state.text !== state.flushedText
      ) {
        state.lastFlushAt = now;
        state.flushedText = state.text;
        await args.onText(state.text);
      }
    }
    if (chunk.usage) {
      const prompt = Number(chunk.usage.prompt_tokens);
      const completion = Number(chunk.usage.completion_tokens);
      if (Number.isFinite(prompt) && Number.isFinite(completion)) {
        state.promptTokens = prompt;
        state.completionTokens = completion;
      }
    }
    return false;
  };

  try {
    let response: Response;
    const reasoningEffort = MODEL_REASONING_EFFORT[model];
    try {
      response = await fetch(NEBIUS_CHAT_COMPLETIONS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${args.apiKey}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: args.system },
            { role: "user", content: args.user },
          ],
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
          temperature: 0.2,
          max_tokens: 400,
          stream: true,
          stream_options: { include_usage: true },
        }),
        signal: controller.signal,
      });
    } catch {
      const incurred =
        stalled || controller.signal.aborted ? computeIncurredCost() : 0;
      throw toNebiusError(stalled, controller.signal.aborted, incurred);
    }

    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new NebiusCallError(`Nebius returned HTTP ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = false;
    try {
      while (!done) {
        // Only network and abort failures are Nebius's; errors from
        // `handleData` (such as a failing `onText` write) pass through as-is.
        let read: ReadableStreamReadResult<Uint8Array>;
        try {
          read = await reader.read();
        } catch {
          throw toNebiusError(
            stalled,
            controller.signal.aborted,
            computeIncurredCost(),
          );
        }
        if (read.done) break;
        buffer += decoder.decode(read.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1 && !done) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (line.startsWith("data:")) {
            done = await handleData(line.slice(5).trim());
          }
          newline = buffer.indexOf("\n");
        }
      }
      state.endedAt = Date.now();
    } finally {
      await reader.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(stallTimer);
    budget.removeEventListener("abort", abort);
  }

  const { firstTokenAt, promptTokens, completionTokens } = state;
  if (firstTokenAt === null || state.text.trim().length === 0) {
    throw new NebiusCallError(
      "Nebius returned an empty answer",
      computeIncurredCost(),
    );
  }
  if (promptTokens === null || completionTokens === null) {
    throw new NebiusCallError(
      "Nebius response had no token usage",
      computeIncurredCost(),
    );
  }

  const endedAt = state.endedAt ?? Date.now();
  const generationSeconds = Math.max(1, endedAt - firstTokenAt) / 1000;
  return {
    text: state.text,
    model: state.model,
    requestedModel: model,
    ttftMs: firstTokenAt - startedAt,
    tokensPerSecond: Number((completionTokens / generationSeconds).toFixed(1)),
    promptTokens,
    completionTokens,
    priorAttemptsCostUsd: 0,
  };
}

/** Maps a fetch or stream-read failure to a message that is safe to store. */
function toNebiusError(
  stalled: boolean,
  aborted: boolean,
  incurredCostUsd = 0,
): NebiusCallError {
  if (stalled) return new NebiusStallError(incurredCostUsd);
  if (aborted) {
    return new NebiusCallError(
      `Nebius did not finish within ${NEBIUS_TIMEOUT_MS / 1000} s`,
      incurredCostUsd,
    );
  }
  return new NebiusCallError("Could not reach Nebius", incurredCostUsd);
}
