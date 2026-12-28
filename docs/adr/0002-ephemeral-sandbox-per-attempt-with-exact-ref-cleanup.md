# Ephemeral Sandbox per Attempt with Exact-Reference Cleanup

Every Attempt provisions a fresh ephemeral sandbox, persists its provider-issued reference as a Sandbox Lease before command execution, and tears down only that exact reference in `finally`, on Kill, or via a scheduled TTL reaper, paired with native provider TTL fallbacks (such as Blaxel `ttl: "5m"` and Daytona `autoStopInterval` / `autoDeleteInterval`). Never enumerate and delete workspace sandboxes via provider `list()`.

## Considered Options

- **Warm reusable sandbox pools:** Faster repeat execution, but masks true cold-start `bootMs` differences in Race Playground and risks cross-run filesystem leakage.
- **Prefix-based workspace sweeps:** Dangerous in shared workspaces where unrelated sandboxes could be deleted.

## Consequences

- Cold-start `bootMs` measurements in Race Playground are honest and directly comparable across Providers.
- Isolation between Runs is strict, and shared provider accounts are protected from wildcard deletes.
