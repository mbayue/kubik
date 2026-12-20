# Nebius Token Factory Research (Run Explanations LLM call)

- **Scope:** Verify the facts behind [ADR 0008](../adr/0008-run-explanations-send-redacted-run-data-to-nebius.md) before adding a Nebius Token Factory chat completion to Kubik for Run Explanations: API shape, live catalog and prices, JSON output, terms, Convex streaming, and Kubik's existing spend-cap and rate-limit pattern. Also picks the `NEBIUS_MODEL_ID`.
- **Sources:** Nebius docs ([quickstart](https://docs.tokenfactory.nebius.com/), [llms.txt index](https://docs.tokenfactory.nebius.com/llms.txt), [API intro](https://docs.tokenfactory.nebius.com/api-reference/introduction.md), [List models](https://docs.tokenfactory.nebius.com/api-reference/models/list-models.md), [Rate limits](https://docs.tokenfactory.nebius.com/ai-models-inference/rate-limits.md), [Structured output](https://docs.tokenfactory.nebius.com/ai-models-inference/json.md), [Inference overview](https://docs.tokenfactory.nebius.com/ai-models-inference/overview.md), [Dec 2026 deprecations](https://docs.tokenfactory.nebius.com/model-deprecations-december-2026.md), [Legal quick guide](https://docs.tokenfactory.nebius.com/legal/legal-quick-guide.md)), the public OpenAPI spec ([openapi.json](https://api.tokenfactory.nebius.com/openapi.json), version `20261217-2b2f7a5b0`, cited as `openapi:<schema>`), Nebius legal ([Services Agreement](https://docs.nebius.com/legal/agreement), [Token Factory Terms](https://docs.nebius.com/legal/token-factory)), `convex@1.51.2` docs in `node_modules/convex/docs/`, [`@convex-dev/persistent-text-streaming` README](https://github.com/get-convex/persistent-text-streaming) (npm latest `0.3.5`, not installed in Kubik), and Kubik source.
- **Live probes (key loaded inside the process from `.env.convex`, never printed or written):** one `GET /v1/models?verbose=true`, then 3 streaming chat completions with `max_tokens: 60` and `stream_options.include_usage: true` against `Qwen/Qwen3-30B-A3B-Instruct-2507`, `nvidia/Nemotron-3_5-Lightning` and `openai/gpt-oss-120b`. Run from `%TEMP%\nebius-probe` with Node. Total spend about $0.0001. Each probe is a single sample from one machine in UTC+7, so latency is indicative, not a benchmark. Labelled "confirmed live" below.
- **Date inspected:** 2026-12-20

---

## Summary

| #   | Question                   | Answer                                                                                                                                                                                                                                                                                                                  | Confidence                                   |
| --- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| 1   | API shape                  | Base `https://api.tokenfactory.nebius.com/v1`, `Authorization: Bearer <key>`, OpenAI chat completions, SSE streaming. Usage `prompt_tokens`/`completion_tokens`/`total_tokens`, also in streams via `stream_options.include_usage` (last chunk, empty `choices`).                                                       | Confirmed live + openapi                     |
| 1   | Timeouts, rate limits      | Documented 30 s time-to-first-token deadline (HTTP 429, code `slow_down`). No total-request timeout documented. Per-model limits e.g. Qwen3-30B 600 RPM / 400K TPM; dynamic scaling; `x-ratelimit-*` headers on every response.                                                                                         | Confirmed live (limits) + docs (30 s)        |
| 2   | Catalog                    | `GET /v1/models` **requires auth** (401 without). `?verbose=true` returns price, context, features. 24 models live; only one `-fast` variant. Seven models are removed on 2026-12-21 (tomorrow).                                                                                                                        | Confirmed live                               |
| 2   | Recommended model          | **`Qwen/Qwen3-30B-A3B-Instruct-2507`**: $0.10 in / $0.30 out per 1M tokens, 262,144 context, non-reasoning, `json_mode` + `structured_outputs`, not deprecated. Measured TTFT 965 ms, about 45 tok/s after first token. Faster alternative: `openai/gpt-oss-120b` ($0.15 / $0.60), but reasoning tokens eat the budget. | Confirmed live                               |
| 3   | JSON output                | `response_format` `json_schema` (`{name, strict, schema}`) worked live on Qwen; `json_object` worked live on gpt-oss-120b. Reasoning models can spend the whole `max_tokens` on reasoning and return empty content (Lightning did).                                                                                     | Confirmed live                               |
| 4   | Merry Shipmas Power-Up     | All three requirements are met by the planned design. Terms permit embedding the API in a customer product with end users. Four clauses to respect (benchmarking, rate limits, AI disclosure, output marking).                                                                                                          | Confirmed by terms; hackathon rules not read |
| 5   | Convex streaming           | A Convex action cannot push partial results to the browser. Practical pattern: action writes batched deltas to a table, client `useQuery` subscribes (documented in `agents/streaming.mdx`). `persistent-text-streaming` is HTTP-action based and not installed. A non-streaming action is enough for v1.               | Confirmed by docs                            |
| 6   | Spend caps and rate limits | Daily USD ledger table per day key + env cap + `tripped` flag, checked at admission and incremented after the call; `@convex-dev/rate-limiter` named limits (per-scope and `global`), checked in a mutation. An "explanation" cap copies this with a new ledger table and 3 new limits.                                 | Confirmed by source                          |

---

## Q1. API shape, streaming, usage, timeouts, rate limits

**Answer:** OpenAI-compatible. **Confidence: confirmed live for everything marked live, otherwise docs/openapi.**

- **Base URL and auth:** `https://api.tokenfactory.nebius.com/v1/` (quickstart, [API intro](https://docs.tokenfactory.nebius.com/api-reference/introduction.md)). Header `Authorization: Bearer <NEBIUS_API_KEY>`. Chat route `POST /v1/chat/completions`. Live: the base URL and Bearer auth worked on all four calls.
- **Request fields (openapi:`ChatCompletionRequest`):** required `model`, `messages`. Also `max_tokens`, `max_completion_tokens` (includes reasoning tokens), `temperature`, `reasoning_effort` (`none|minimal|low|medium|high|xhigh|max`), `stream`, `stream_options`, `response_format`, `service_tier` (`auto|default|flex`), `extra_body`. `max_tokens` defaults to 131072 when omitted, so always set it.
- **Streaming:** `stream: true` returns `text/event-stream`, `data: {...}` events, ended by `data: [DONE]` (openapi:`stream`). Live: all three streamed fine, 27 to 62 chunks for 60 tokens.
- **Usage, non-streaming:** `usage.{prompt_tokens, completion_tokens, total_tokens}` plus optional `prompt_tokens_details.cached_tokens` and `completion_tokens_details.reasoning_tokens` (openapi:`Usage`).
- **Usage, streaming:** yes, with `stream_options: { include_usage: true }`. Live: the final chunk has `choices: []` and a populated `usage`; earlier chunks have `usage: null`. Keys of that chunk: `id,object,created,model,choices,usage` (gpt-oss adds `system_fingerprint`). Live usage objects:
  - Qwen: `{"prompt_tokens":124,"total_tokens":184,"completion_tokens":60}`
  - Lightning: same counts plus `completion_tokens_details: {"reasoning_tokens":60}`, `prompt_cache_hit_tokens: 0`, `prompt_cache_miss_tokens: 124`
  - gpt-oss-120b: `prompt_tokens: 171`, `prompt_tokens_details: {"cached_tokens": 64}` (a shared system prompt prefix was already cached on the first call).
- **Model echo:** the stream's `model` field returned the requested id unchanged for all three (live). This is the value to display as "live model name".
- **Timeouts:** the only documented deadline is on the OpenAPI 429 example `deadline_exceeded`: `"Time to first token exceeded 30 s"`, `type: timeout`, `code: slow_down` (openapi:`/v1/chat/completions` responses). No total-duration timeout is documented. Set a client-side abort (suggested 20 s) inside the Convex action.
- **Error statuses (openapi):** 401 `unauthenticated`, 402 `credit_balance_exhausted`, 404 `model_not_found`, 413 body over 128 MiB, 422 validation, 429 `rate_limit_exceeded` / `slow_down`, 500, 503, 529 `System is overloaded`. A 529 is not a rate-limit error and the docs say to retry with backoff and jitter, then try a fallback model ([rate limits](https://docs.tokenfactory.nebius.com/ai-models-inference/rate-limits.md)). A stream can also end with an in-band `data: {"error": {...}}` event followed by `[DONE]` (openapi `text/event-stream` example `internal_server_error`), so check each event for an `error` key.
- **Rate limits:** per project and model, rolling dynamic limits that scale up x1.2 per 15 min window at 80% use, down by one third at 50% use, ceiling 4x base ([rate limits](https://docs.tokenfactory.nebius.com/ai-models-inference/rate-limits.md)). Response headers on every call (live): `x-ratelimit-limit-requests`, `-limit-tokens`, `-remaining-requests`, `-remaining-tokens`, `-reset-*`, `x-ratelimit-dynamic-*`, plus `x-request-id`. Live base limits for this key: Qwen3-30B 600 RPM / 400,000 TPM, Lightning 1000 RPM / 2,000,000 TPM, gpt-oss-120b 600 RPM / 500,000 TPM, all at scale 1.00.
- **Public endpoints caveat:** Nebius says public (serverless) endpoints are "intended for testing and non-critical workloads" and the processing region can change without notice ([legal quick guide, section 5.1](https://docs.tokenfactory.nebius.com/legal/legal-quick-guide.md)). Fine for an explanation feature that degrades to "hidden".

## Q2. Live catalog and model choice

**Answer:** `GET https://api.tokenfactory.nebius.com/v1/models` needs a Bearer key (401 `Couldn't authenticate. Reason: token is not present` without one, openapi:`/v1/models` 401, and the unauthenticated fetch returned 401). `?verbose=true` returns the rich schema: `context_length`, `pricing.{prompt,completion,input_cache_read}` (USD **per token** as strings, multiply by 1e6), `quantization`, `supported_features`, `per_request_limits`, `status`. **Confidence: confirmed live.**

- Live result 2026-12-20: HTTP 200 in 3.6 s, 24 models (1 embedding, 23 text or vision). `status` was absent from the returned objects, so the catalog itself is the "active" signal. Only one `-fast` model is listed: `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast` ($0.60 / $2.40, 60 RPM). Fast flavor = `-fast` suffix, same outputs, lower latency and higher price ([overview](https://docs.tokenfactory.nebius.com/ai-models-inference/overview.md)). No cheap model has a `-fast` flavor today.
- **Retired on 2026-12-21 (tomorrow), still in the live catalog today** ([Dec 2026 notice](https://docs.tokenfactory.nebius.com/model-deprecations-december-2026.md)): `google/gemma-3-27b-it`, `MiniMaxAI/MiniMax-M3`, `NousResearch/Hermes-4-405B`, `nvidia/nemotron-3-super-120b-a12b`, `nvidia/Nemotron-3-Ultra-550b-a55b`, `nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B`, `zai-org/GLM-5.2`. Do not pick any of these. Earlier removals (not in the catalog any more): Llama-3.3-70B, Qwen3-32B, Qwen3-235B-Instruct-2507, gpt-oss-120b-fast and others ([Aug](https://docs.tokenfactory.nebius.com/august-2026-deprecation-notice.md), [Nov](https://docs.tokenfactory.nebius.com/november-2026-deprecation-notice.md), [June](https://docs.tokenfactory.nebius.com/june-2026-deprecation-notice.md) notices).

Candidates, all from the live verbose catalog (price per 1M tokens, USD):

| Model id                                    | In   | Out  | Cached in | Context   | Features (live)                                 | Status                 |
| ------------------------------------------- | ---- | ---- | --------- | --------- | ----------------------------------------------- | ---------------------- |
| `Qwen/Qwen3-30B-A3B-Instruct-2507`          | 0.10 | 0.30 | 0.10      | 262,144   | tools, json_mode, structured_outputs            | Active                 |
| `nvidia/Nemotron-3_5-Lightning`             | 0.06 | 0.24 | 0.03      | 1,048,576 | tools, reasoning                                | Active                 |
| `openai/gpt-oss-120b`                       | 0.15 | 0.60 | 0.10      | 131,072   | tools, json_mode, structured_outputs, reasoning | Active                 |
| `zai-org/GLM-5.3-Flash`                     | 0.15 | 0.50 | 0.03      | 1,048,576 | tools, reasoning (text+image)                   | Active                 |
| `deepseek-ai/DeepSeek-V4.1-Flash-1017`      | 0.30 | 1.20 | 0.006     | 1,048,576 | tools, reasoning (text+image)                   | Active                 |
| `deepseek-ai/DeepSeek-V4.1-Flash-1017-fast` | 0.60 | 2.40 | 0.012     | 1,048,576 | tools, reasoning                                | Active (only `-fast`)  |
| `google/gemma-3-27b-it`                     | 0.10 | 0.30 | 0.04      | 110,000   | tools                                           | **Retires 2026-12-21** |
| `nvidia/NVIDIA-Nemotron-3-Nano-30B-A3B`     | 0.06 | 0.24 | 0.012     | 262,144   | tools, reasoning                                | **Retires 2026-12-21** |

Measured on a 124-token prompt (system + one Run summary), `max_tokens: 60`, streaming. **Confirmed live**, single sample each:

| Model                                             | Headers | TTFT (first content)    | Total   | Output tokens           | Notes                                                                                                         |
| ------------------------------------------------- | ------- | ----------------------- | ------- | ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `Qwen/Qwen3-30B-A3B-Instruct-2507`                | 963 ms  | 965 ms                  | 2301 ms | 60 (all content)        | 44.9 tok/s after first token; valid JSON matching the schema; `finish_reason: length` at exactly 60.          |
| `nvidia/Nemotron-3_5-Lightning`                   | 391 ms  | none (reasoning 392 ms) | 715 ms  | 60 (all reasoning)      | 84 tok/s overall; **content was empty**: `reasoning_tokens: 60`. Needs a larger budget or `reasoning_effort`. |
| `openai/gpt-oss-120b` (`reasoning_effort: "low"`) | 415 ms  | 504 ms                  | 580 ms  | 60 (about 30 reasoning) | 103 tok/s overall; JSON started correctly but was cut at 60 tokens.                                           |

**Recommendation: `NEBIUS_MODEL_ID=Qwen/Qwen3-30B-A3B-Instruct-2507`.**

- **Cost:** $0.10 / $0.30 per 1M. A realistic explanation (about 1,000 to 1,500 prompt tokens per ADR 0008's payload, 150 output tokens) costs about $0.0002 (estimate from the live prices; the 124+60 token probe cost $0.00003). A $0.50/day cap is roughly 2,500 explanations.
- **Predictable output budget:** it is a non-reasoning instruct model, so `max_tokens: 200` means 200 visible tokens. Lightning and gpt-oss spent the budget on reasoning (Lightning returned nothing).
- **JSON:** the only cheap model with `json_mode` and `structured_outputs` tags and a live-verified `json_schema` result.
- **Not retiring:** Nebius names it as the Nov 2026 replacement for Qwen3-235B-Instruct.
- **Cost of the choice:** it is the slowest of the three (about 1 s to first token, 45 tok/s). A 150-token answer should take roughly 4 to 5 s total (extrapolated from the 60-token sample, not measured). If that is too slow, switch to `openai/gpt-oss-120b` with `reasoning_effort: "low"` and `max_tokens` of about 400 (about 2x faster in this sample, 1.5x to 2x the price, more tokens billed because of reasoning) after measuring a full-length call. Changing models is an env var change only.
- **Needs a follow-up probe:** `Nemotron-3_5-Lightning` is the cheapest ($0.06 / $0.24), fastest here, and Nebius's favoured replacement for several retired models, but `reasoning_effort` behaviour was not tested (probe budget was 3 calls). Worth one call with `reasoning_effort: "none"` and `max_tokens: 200` before dismissing it.

## Q3. JSON and structured output

**Answer:** supported, with caveats. **Confidence: confirmed live.**

- **Docs:** `response_format` takes `{"type": "json_schema"}` (strict schema) or `{"type": "json_object"}` ([structured output](https://docs.tokenfactory.nebius.com/ai-models-inference/json.md)). Support depends on the model: look for the `json_mode` / `structured_outputs` entries in `supported_features`. Always also instruct the model to answer in JSON in the prompt.
- **Doc inconsistencies:** (1) the `response_format` description in the OpenAPI spec says "Only `json_object` or `text` is supported", but the same spec's `ResponseFormat.type` enum includes `json_schema`, and the docs page shows it. (2) The docs' Python/cURL examples show `"json_schema": Film.model_json_schema()` (bare schema) while the spec requires `{name, schema, strict?, description?}` (openapi:`JsonSchemaResponseFormat`; `name` and `schema` required). Use the OpenAI shape.
- **Live:** `response_format: {"type":"json_schema","json_schema":{"name":"run_explanation","strict":true,"schema":{...}}}` on Qwen3-30B returned HTTP 200 and a schema-valid object (`{"summary": "...", "reason": "..."}`). `{"type":"json_object"}` returned 200 on Lightning (no useful content, see Q2) and on gpt-oss-120b (JSON, truncated by the token cap).
- **Gotchas:** with a hard `max_tokens`, JSON can be cut mid-string (`finish_reason: "length"`), so size the cap above the longest legitimate answer and `JSON.parse`/validate with Zod server-side before saving. A failed or truncated call must not be saved (matches ADR 0008).

## Q4. Merry Shipmas Nebius Power-Up requirement and terms

**Answer:** the planned design satisfies the three requirements as stated by the task (repo shows `api.tokenfactory.nebius.com/v1`, an active `NEBIUS_MODEL_ID` from the live catalog, live model name and latency on a user-facing path, real token consumption). The hackathon's own rules were not read here. **Confidence: confirmed for what the live API returns; terms read in full for the cited sections.**

- **Active model id from the live catalog:** `Qwen/Qwen3-30B-A3B-Instruct-2507` appears in the live `/v1/models?verbose=true` result (2026-12-20).
- **Live model name:** the response `model` field echoes the id (live). **Latency:** measure server-side in the action with `performance.now()` around the fetch (time to first byte, and total), store it with the explanation. **Real token consumption:** store `usage.prompt_tokens` / `completion_tokens` from the response (non-streaming) or the final stream chunk (live-verified).
- **Terms permit this use.** [Token Factory Terms 2.5](https://docs.nebius.com/legal/token-factory) grants the right to incorporate the API into a "Customer Product ... (including allowing its End Users to use such Services through such Customer Product)". The key stays server-side (2.5 makes the customer responsible for key security).
- **Clauses to respect:**
  1. **No benchmarking.** [Agreement 4.1.10(c)](https://docs.nebius.com/legal/agreement): no use "to ... engage in competitive analysis or benchmarking". Showing the latency of your own request is operational telemetry. Do not publish Nebius-vs-other-provider speed comparisons built from these numbers.
  2. **Rate limits.** Agreement 4.1.9(b) and Token Factory Terms section 5 forbid exceeding or bypassing rate limits. Kubik's own limits (Q6) should stay below Nebius's 600 RPM for the chosen model.
  3. **AI disclosure.** Token Factory Terms section 5: do not represent Output as human-generated where disclosure is required or it would be deceptive. Label Run Explanations as AI-written.
  4. **Marking.** Terms section 3.1: Nebius may apply marking (watermarking) to Output "to the extent technically feasible"; do not strip or alter it.
  5. **Professional use.** Agreement 4.1.10(a)/(b) bar consumer, personal or non-professional non-commercial use "unless otherwise provided by Nebius". Kubik is a developer product, so this should be fine; the hackathon credits presumably count as "otherwise provided", but confirm against the Power-Up rules.
- **Data handling (matches ADR 0008):** [Token Factory Terms 6.1](https://docs.nebius.com/legal/token-factory) lets Nebius process Input and Output to run the service and to train smaller speculative-decoding models. The terms (6.4) say Zero Data Retention is the default; the legal quick guide (sections 3.3 and 4.2) says the opposite (inputs/outputs kept for speculative decoding unless ZDR is enabled), and says the Terms prevail on inconsistency. Enable ZDR in the Token Factory organization settings so the redacted run data is not retained either way. Neither source says content is used to train Nebius's or third-party models.

## Q5. Can a Convex action stream partial results to the browser?

**Answer:** not directly; use database deltas (or an HTTP action), and for a 150-token answer a non-streaming action is acceptable for v1. **Confidence: confirmed by docs; Kubik-specific cost estimate is an inference.**

- **Convex 1.51.2 guidance:**
  - [`node_modules/convex/docs/what-to-use-when.md`](../../node_modules/convex/docs/what-to-use-when.md): "Stream LLM text to the page and keep it" points to `@convex-dev/persistent-text-streaming` (README expected at `node_modules/@convex-dev/persistent-text-streaming/README.md`; **not installed in Kubik**, only `action-retrier` and `rate-limiter` are). For full chat agents it points to `@convex-dev/agent`. Also: "Clients see changes live: built in: every `useQuery` is a subscription."
  - [`node_modules/convex/docs/agents/streaming.mdx:17-26`](../../node_modules/convex/docs/agents/streaming.mdx): the recommended asynchronous pattern is to save streaming parts to the database in groups ("deltas") from a background function, with clients subscribing via normal queries. Section "Advanced: Streaming deltas asynchronously without using an Agent" (line 304) shows the same without the Agent component. It says deltas are debounced (`throttleMs`) to avoid excessive writes.
  - [`node_modules/convex/docs/functions/http-actions.mdx:174`](../../node_modules/convex/docs/functions/http-actions.mdx): HTTP actions may return a `ReadableStream` body (the only way to stream bytes to a browser directly; response cap 100 MiB, 64 MiB RAM in the Convex runtime).
  - [`functions/actions.mdx:214-228`](../../node_modules/convex/docs/functions/actions.mdx): plain `fetch` works in the default Convex runtime, so an explanation action does not need `"use node"` or the `openai` SDK. Limits: Node action 10 min (`actions.mdx:340`), Convex-runtime action 30 min (`production/state/limits.mdx:159-160`).
- **`@convex-dev/persistent-text-streaming` 0.3.5** (README, peers `convex ^1.32`, `react ~18.3 || ^19`; Kubik has React 19): an HTTP action streams chunks to the driving browser (`useStream` hook) while saving to the DB at sentence boundaries for other viewers. It needs an exposed `convex.site` route, CORS handling, and a new component in `convex.config.ts`. Heavier than needed here.
- **Recommendation for this feature (one clear path):**
  1. **v1: a single non-streaming internal action** called from a public action/mutation, saved once per Run (ADR 0008 says one saved explanation per Run, reused for every viewer). Use `fetch` with `stream: false`, record `performance.now()` latency and `usage`, save, and let the UI watch the saved explanation with `useQuery`. Expect roughly 4 to 5 s with Qwen3-30B at 150 tokens (extrapolated).
  2. **If a live-typing effect is wanted:** call with `stream: true, stream_options: {include_usage: true}`, parse SSE in the action, buffer text and flush to an `explanations` doc through an `internalMutation` every ~200 ms or 20 chunks, then write the final text, latency and usage in one last mutation. This is the same pattern as Kubik's run logs. 150 tokens at 45 tok/s is about 3.3 s, so roughly 15 to 17 mutations per explanation (estimate).
- **Prior art in Kubik, `runLogs` batching:**
  - [`convex/providers/executor.ts:21-23`](../../convex/providers/executor.ts): `FLUSH_INTERVAL_MS = 200`, `FLUSH_BATCH_THRESHOLD = 20`, `MAX_CHUNKS_PER_MUTATION = 100`; caps `MAX_RUN_LOG_CHUNKS = 2_000`, `MAX_RUN_LOG_BYTES = 512 * 1024` (lines 24-25).
  - `executor.ts:221-279`: chunks go into `pendingChunks`; `pushLogChunk` flushes when 20 are pending or 200 ms have passed since the last flush; flushes are serialized on a promise chain (`flushChain`) so batches stay ordered; `flushLogs()` drains at the end and in error paths (lines 349, 372, 400).
  - [`convex/runs.ts:985-1015`](../../convex/runs.ts): `internalAppendLogs` takes `chunks[]`, reads the last `seq` via index `by_runId_seq` (`schema.ts:111-119`), inserts with incrementing `seq`. Clients read the table through a normal query (`runs.ts:418-423`).
  - Reuse: one mutation per flush, an ordered flush chain, a hard output cap, and a flush in `finally`. For explanations a single doc whose `text` is patched is simpler than a chunk table because the whole text is under 1 KB.

## Q6. Kubik spend caps and rate limits (prior art for an "explanation" cap)

**Answer:** two daily USD ledgers and a set of named token-bucket / fixed-window limits, all enforced in a mutation. **Confidence: confirmed by source.**

- **Components** ([`convex/convex.config.ts:1-27`](../../convex/convex.config.ts)): `app.use(actionRetrier)`, `app.use(rateLimiter)`. Env vars are declared in `defineApp({ env: {...} })` (lines 7-23), e.g. `DAILY_BUDGET_CAP_USD`, `SESSION_DAILY_BUDGET_CAP_USD`, all `v.optional(v.string())`. `NEBIUS_API_KEY`, `NEBIUS_MODEL_ID` and an explanation cap env var need entries here before `env.X` type-checks (`import { env } from "./_generated/server"`, as in `guardrails.ts:6`).
- **Daily USD cap helpers** ([`convex/guardrails.ts`](../../convex/guardrails.ts)):
  - Default constants at lines 21 and 28 (`DEFAULT_DAILY_BUDGET_CAP_USD = 2.0`, `DEFAULT_SESSION_DAILY_BUDGET_CAP_USD = 5.0`).
  - `getDailyBudgetCapUsd()` (84-92): read env string, trim, `Number`, fall back to the default when empty, non-finite or not positive, round to 2 decimals.
  - `getUtcDayKey` (94, `YYYY-MM-DD` in UTC) and `msUntilNextUtcDay` (98) give the ledger key and the `retryAfterMs`.
- **Ledger tables** ([`convex/schema.ts:163-170`](../../convex/schema.ts) and `:250-258`): `budgetLedger { dayKey, spentUsd, capUsd, realRunsCount, tripped, updatedAt }` index `by_dayKey`; `sessionBudgetLedger` adds `demoSpentUsd` and `realSessionsCount`. One row per UTC day.
- **Admission:** `enforceSharedRealGuardrails(ctx, {scopeKey, realRunCount, now})` ([`guardrails.ts:218-287`](../../convex/guardrails.ts)): (1) `readBudgetTrippedInMutation` (205) looks up today's row and treats `tripped || spentUsd >= capUsd` as exhausted, throwing `ConvexError({ code: "budget_exceeded", message: "...", retryAfterMs: msUntilNextUtcDay })`. (2) Four `rateLimiter.limit(ctx, name, {key, count})` calls in parallel. (3) A failed per-minute limit throws `code: "rate_limited"` with the limiter's `retryAfter` (fallback 60 s); a failed daily limit throws the same code with a day-based retry. Called from `runs.ts:220`. The session version is `enforceSessionRealGuardrails` (485-605), which also caps demo spend at `min(0.5, cap * 0.2)` and checks concurrency.
- **Spend recording:** `recordRealProviderSpend(ctx, {costUsd, now})` ([`guardrails.ts:289-329`](../../convex/guardrails.ts)): finds today's row, adds `max(0, costUsd)` rounded to 6 decimals, sets `tripped = spentUsd >= capUsd`, patches or inserts. Called after the run completes (`runs.ts:340`). The session twin is `recordRealSessionSpend` (607). `internalRecordSpend` / `internalRecordSessionSpend` (331, 657) expose it as internal mutations. Note the cap is checked before and charged after, so concurrent calls can overshoot slightly; the per-minute limits bound this. For explanations (cost about $0.0002) the overshoot is negligible.
- **Rate limiter definitions** (`guardrails.ts:117-184`, `new RateLimiter(components.rateLimiter, {...})`, `@convex-dev/rate-limiter` 0.5.0): named configs of `kind: "token bucket"` (`rate`, `period: MINUTE|HOUR`, `capacity`) or `kind: "fixed window"` (`rate`, `period: DAY`, `start: 0`). Per-caller keys are strings such as `"shared:ui"`, `"byok:session"`, `` `sdk:${apiKeyId}` `` (`runs.ts:466, 510, 573`); global limits use the key `"global"`. Examples: `realRunsPerMinute` 10/min bucket, `realRunsPerDay` 200/day, `globalRealRunsPerMinute` 20/min, `globalRealRunsPerDay` 250/day, `createApiKeyPerHour` 10/hour, `demoSessionsPerDay` 15/day.
- **Constraint:** `rateLimiter.limit` takes a mutation ctx, so an action must do admission through an `internalMutation` before calling Nebius, and record spend through another one after.

**How an "explanation" cap would follow the pattern (ADR 0008: daily USD cap, per-owner hourly limit, global daily limit, structured "paused until tomorrow" error):**

1. `convex.config.ts`: add optional env `EXPLANATION_DAILY_BUDGET_CAP_USD`, `NEBIUS_API_KEY`, `NEBIUS_MODEL_ID`.
2. `schema.ts`: add `explanationBudgetLedger { dayKey, spentUsd, capUsd, explanationsCount, tripped, updatedAt }` with index `by_dayKey`, plus the explanation doc (text, model, latencyMs, promptTokens, completionTokens, costUsd, runId).
3. `guardrails.ts`: `DEFAULT_EXPLANATION_DAILY_BUDGET_CAP_USD` (suggest 0.50), `getExplanationDailyBudgetCapUsd()` cloned from `getDailyBudgetCapUsd`, and new limits `explainPerOwnerPerHour` (token bucket, e.g. 20/hour), `explainPerMinute` (global bucket, kept well under 600 RPM) and `globalExplainPerDay` (fixed window).
4. Admission mutation (clone of `enforceSharedRealGuardrails`): ledger `tripped` check throwing `ConvexError({ code: "budget_exceeded", retryAfterMs: msUntilNextUtcDay(now) })`, then the limiter calls throwing `rate_limited`.
5. After the call: an internal mutation that saves the explanation and calls a `recordExplanationSpend` clone. Cost = `prompt_tokens * 0.10e-6 + completion_tokens * 0.30e-6` for the chosen model (read the prices from the catalog or an env constant; do not hardcode for a model that may change).

## Blockers and open items

- **No blockers for the design.** The key, catalog and API all work.
- **Retirement tomorrow:** seven catalog models leave on 2026-12-21; do not choose any of them. The recommended model is not affected.
- **Latency vs budget:** Qwen3-30B is slower than the reasoning alternatives in this sample; decide after measuring a full-length (about 150 token) call whether about 4 to 5 s is acceptable or whether to use gpt-oss-120b.
- **Unverified:** `Nemotron-3_5-Lightning` with `reasoning_effort: "none"`; non-streaming latency; behaviour under the 30 s TTFT deadline; whether Nebius applies visible output marking to this model; hackathon rules text.
- **Docs inconsistencies to tolerate:** `response_format` description vs enum (Q3) and ZDR default (Q4).

## Follow-up probe: full-length answers (2026-12-20)

Same streamed setup, a realistic failed-Run prompt asking for three labelled lines (`Why:`, `What happened:`, `Fix:`), `max_tokens: 400`, `temperature: 0.2`. Confirmed live, one call each.

| Model                              | Settings                   | First token | Total   | Output tokens | Reasoning tokens | Visible tok/s | Three labels |
| ---------------------------------- | -------------------------- | ----------- | ------- | ------------- | ---------------- | ------------- | ------------ |
| `Qwen/Qwen3-30B-A3B-Instruct-2507` | none                       | 2053 ms     | 3977 ms | 75            | 0                | 39            | yes          |
| `nvidia/Nemotron-3_5-Lightning`    | `reasoning_effort: "none"` | 459 ms      | 715 ms  | 72            | 0                | 281           | yes          |
| `openai/gpt-oss-120b`              | `reasoning_effort: "low"`  | 522 ms      | 839 ms  | 157           | 0                | 495           | yes          |

- With `reasoning_effort: "none"`, Lightning spends no tokens on reasoning, answers in under 1 s, and is the cheapest listed model ($0.06 in / $0.24 out per 1M). This supersedes the Qwen recommendation above for the Run Explanation use case.
- All three read the bare `Why:` label as "why did it fail"; the prompt must label the route section explicitly (for example `Why this Provider:`).

## Model choice for Run Explanations

`nvidia/Nemotron-3_5-Lightning` with `reasoning_effort: "none"`. It is an open-weight model (released 2026-08-11 under the OpenMDW 1.1 license, per the builder; the Hugging Face weights page requires sign-in, so this was not checked from this machine). Live on dev 2026-12-20: 414 to 422 ms first token, 185 to 286 tok/s, about 100 to 120 completion tokens, about $0.00006 per explanation. One request stalled with no first token and hit the 20 s timeout; the retry finished in 422 ms.

- **Zero Data Retention:** enabled in the Nebius org settings by the builder on 2026-12-20, so Nebius keeps no Run Explanation prompts or outputs (ADR-0008).

## First-token stalls and the fallback model (2026-12-20)

Six streamed calls per model with a short prompt (`max_tokens: 60`, 8 s first-token deadline), first-token times in ms. Confirmed live. Measured with the first version of `scripts/probe-nebius.ts`; re-run it with `bun run probe:nebius` and add a new dated section.

| Model                              | Settings                   | First token (6 calls)          |
| ---------------------------------- | -------------------------- | ------------------------------ |
| `nvidia/Nemotron-3_5-Lightning`    | `reasoning_effort: "none"` | 811, 822, 844, 878, 885, 7180  |
| `openai/gpt-oss-120b`              | `reasoning_effort: "low"`  | 399, 799, 801, 854, 1049, 1248 |
| `Qwen/Qwen3-30B-A3B-Instruct-2507` | none                       | 737, 819, 842, 851, 914, 1025  |

- On prod, an explanation failed with "Nebius did not start answering within 8 s" after two consecutive stalls on Lightning (the first request and its retry on the same model).
- Lightning usually starts in under 1 s but has a long tail; gpt-oss-120b (open-weight, Apache-2.0) and Qwen3-30B had no stall in this sample.
- Kubik now aborts a request with no first token after 4 s and retries once on `NEBIUS_FALLBACK_MODEL_ID` (`openai/gpt-oss-120b`, $0.15 in / $0.60 out per 1M), inside the same 20 s budget. The badge names the model that answered.
