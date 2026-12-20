# Run Explanations Send Redacted Run Data to Nebius Token Factory

Run Explanations are written by an open model on Nebius Token Factory (`api.tokenfactory.nebius.com/v1`, model from `NEBIUS_MODEL_ID`), called from a Convex action with a server-side `NEBIUS_API_KEY`. This is the first time Kubik sends Run content to a third party that is not the sandbox Provider running it, so the payload is fixed: the command, policy and route chain, each Attempt's Provider, status, timing, cost, exit code, failure class and error message, the candidates' current prices and boot baselines, and only the last 2 KB of stderr and 1 KB of stdout after the existing key redaction. Provider BYOK keys and Sentry-scrubbed fields never enter the prompt.

## Considered Options

- **Self-host a small model or run it inside a sandbox:** keeps Run output in-house, but adds a GPU or a per-click sandbox boot, and breaks the Merry Shipmas Nebius Power-Up, which needs Token Factory usage.
- **Send the full Run log:** better answers for long outputs, but larger prompts, higher token spend on a shared key, and more user output leaving Kubik.

## Consequences

- One Run Explanation is saved per Run and reused for every viewer; anyone may request it on a public Run, only the owner on a private Run, and only after the Run finishes. A failed Nebius call is not saved, so it can be retried.
- Shared Nebius spend is bounded like Runs and Sessions: a daily USD cap, a per-owner hourly limit and a global daily limit, with a structured "paused until tomorrow" error when a cap trips.
- The explanation uses today's fleet prices and boot baselines, not a snapshot taken at routing time, and says so; snapshotting would change the Run schema.
- Without `NEBIUS_API_KEY` or `NEBIUS_MODEL_ID`, the Explain control is hidden.
- A first-token stall on the primary model is retried once on `NEBIUS_FALLBACK_MODEL_ID` (open-weight `openai/gpt-oss-120b`), and the badge names the model that answered.
