import { useMemo, useRef, useState, type FormEvent } from "react";
import {
  BookOpenIcon,
  CheckIcon,
  CopyIcon,
  KeyRoundIcon,
  PlusIcon,
} from "lucide-react";
import { useMutation, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import {
  EmptyState,
  InlineRefreshingHint,
  RoutePreviewSkeleton,
  SectionErrorBoundary,
} from "@/components/AsyncStates";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  getActiveByokProviders,
  type SessionByokCredentials,
} from "@/lib/byok";
import type { DocSlug } from "@/lib/docsRoutes";
import { isPlainLeftClick } from "@/lib/navigation";
import { useOwnerSecret } from "@/lib/owner";
import {
  formatBootStallFallback,
  formatPolicyLabel,
} from "@/lib/routingLabels";
import { getConvexHttpBaseUrl, isByokTarget } from "@/lib/runDisplay";
import { useConfirmWindow } from "@/lib/useConfirmWindow";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { useStableQuery } from "@/lib/useStableQuery";
import { RoutingPolicyBar } from "./RoutingPolicyBar";

type CopyTarget = "rawKey" | "operatorCli" | "sdkSnippet" | "curlSnippet";

export interface RoutingSdkViewProps {
  byokCredentials: SessionByokCredentials;
  onOpenDocs?: (slug?: DocSlug) => void;
}

interface CreatedApiKeyNotice {
  apiKeyId: Id<"apiKeys">;
  name: string;
  prefix: string;
  rawKey: string;
  scopes: ReadonlyArray<string>;
  createdAt: number;
}

function formatTimestamp(ms: number): string {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

export function RoutingSdkView({
  byokCredentials,
  onOpenDocs,
}: RoutingSdkViewProps) {
  const ownerSecret = useOwnerSecret();
  const [todayKey] = useState(() => new Date().toISOString().slice(0, 10));
  const byokProviders = useMemo(
    () => getActiveByokProviders(byokCredentials),
    [byokCredentials],
  );

  const routingPolicy = useQuery(api.routing.getRoutingPolicy, { ownerSecret });
  const {
    data: routePreview,
    isInitialLoading: routePreviewLoading,
    isRefreshing: routePreviewRefreshing,
  } = useStableQuery(api.routing.getRoutePreview, {
    byokProviders,
    dayKey: todayKey,
    ownerSecret,
  });
  const {
    data: apiKeys,
    isInitialLoading: apiKeysLoading,
    isRefreshing: apiKeysRefreshing,
  } = useStableQuery(api.apiKeys.listApiKeys, { ownerSecret });

  const updateRoutingPolicy = useMutation(api.routing.updateRoutingPolicy);
  const createApiKey = useMutation(api.apiKeys.createApiKey);
  const revokeApiKey = useMutation(api.apiKeys.revokeApiKey);

  const [keyName, setKeyName] = useState("");
  const [creatingKey, setCreatingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<CreatedApiKeyNotice | null>(
    null,
  );
  const [revokingKeyId, setRevokingKeyId] = useState<Id<"apiKeys"> | null>(
    null,
  );
  const keyNameInputRef = useRef<HTMLInputElement | null>(null);
  const revokeConfirm = useConfirmWindow<Id<"apiKeys">>({
    resetMs: 5000,
    getFallbackFocus: () => keyNameInputRef.current,
  });
  const [sdkTab, setSdkTab] = useState<"runs" | "sessions">("runs");
  const {
    copiedKey: copiedTarget,
    copyError,
    copy: handleCopy,
  } = useCopyFeedback<CopyTarget>({
    resetMs: 2000,
    errorMessage: "Clipboard access unavailable. Copy the text manually.",
  });

  const httpBaseUrl = getConvexHttpBaseUrl();

  const operatorCliSnippet = `npx convex run apiKeys:internalCreateApiKey '{"name":"prod-agent","scopes":["runs","sessions"]}'`;

  const tsRunsSnippet = `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${httpBaseUrl}",
  apiKey: process.env.KUBIK_API_KEY!,
});

const preview = await kubik.routePreview({ expectedSeconds: 10 });
console.log("Route:", preview.providerId, preview.estimatedCostUsd);

const result = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  idempotencyKey: "agent-task-001",
  onStdout: (chunk) => console.log(chunk),
  onStderr: (chunk) => console.error(chunk),
});
console.log("Status:", result.run.status, "Cost:", result.run.costUsd);

const race = await kubik.race({
  command: "uname -a && node -v",
  runtime: "bash",
  providers: ["daytona", "blaxel", "instabox", "luxor"],
});
console.log("Race ID:", race.raceId);`;

  const tsSessionsSnippet = `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${httpBaseUrl}",
  apiKey: process.env.KUBIK_API_KEY!,
});

await using session = await kubik.sessions.create({
  provider: "instabox",
  ttlSeconds: 3600,
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY },
});

await session.files.write("/tmp/kubik-workspace/config.json", '{"env":"ci"}');
const check = await session.exec("cat /tmp/kubik-workspace/config.json");
console.log("Workspace config:", check.stdout);

const cmd = await session.startCommand("cat config.json && node -v", { cwd: "/tmp/kubik-workspace" });
const done = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
console.log("Exit:", done.command.exitCode);`;

  const activeSdkSnippet =
    sdkTab === "runs" ? tsRunsSnippet : tsSessionsSnippet;

  const curlSnippet =
    sdkTab === "runs"
      ? `curl -X POST "${httpBaseUrl}/v1/runs" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: cli-probe-001" \\
  -d '{"command":"uname -a && python3 --version","runtime":"bash","wait":true}'`
      : `curl -X POST "${httpBaseUrl}/v1/sessions" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "X-Kubik-Instabox-Key: $INSTABOX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"provider":"instabox","ttlSeconds":3600}'`;

  async function handleCreateKey(event: FormEvent) {
    event.preventDefault();
    const trimmed = keyName.trim();
    if (!trimmed) {
      setKeyError("Enter a label before generating an API key.");
      return;
    }

    setCreatingKey(true);
    setKeyError(null);
    try {
      const issued = await createApiKey({ name: trimmed, ownerSecret });
      setCreatedKey(issued);
      setKeyName("");
    } catch (error) {
      setKeyError(
        error instanceof Error ? error.message : "Failed to generate API key.",
      );
    } finally {
      setCreatingKey(false);
    }
  }

  async function handleRevokeKey(apiKeyId: Id<"apiKeys">) {
    if (revokeConfirm.isArmed(apiKeyId)) {
      revokeConfirm.cancel();
    }
    setRevokingKeyId(apiKeyId);
    setKeyError(null);
    try {
      await revokeApiKey({ apiKeyId, ownerSecret });
      setCreatedKey((prev) => (prev?.apiKeyId === apiKeyId ? null : prev));
    } catch (error) {
      setKeyError(
        error instanceof Error ? error.message : "Failed to revoke API key.",
      );
    } finally {
      setRevokingKeyId((prev) => (prev === apiKeyId ? null : prev));
    }
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 py-6 sm:py-8"
    >
      <div className="flex flex-col justify-between gap-4 border-b border-[var(--core-line)] pb-6 lg:flex-row lg:items-end">
        <div>
          <div className="core-kicker mb-2">03 / Routing &amp; SDK</div>
          <h1 className="core-workspace-h1">Routing &amp; SDK</h1>
          <p className="mt-1.5 text-[15px] leading-relaxed text-[var(--core-mute)]">
            Set the Routing Policy, check the Route Preview, create API keys,
            and connect Bun or Node agents.
          </p>
        </div>

        <div className="core-panel flex flex-col gap-0.5 px-3.5 py-2.5 font-mono text-[12px] lg:shrink-0">
          <span className="text-[11px] font-bold tracking-[0.06em] text-[var(--core-mute)] uppercase">
            HTTP endpoint
          </span>
          <strong className="font-medium break-all text-[var(--core-fg)] sm:break-normal">
            {httpBaseUrl}
          </strong>
        </div>
      </div>

      <SectionErrorBoundary title="Routing policy and preview unavailable">
        <section
          aria-label="Routing policy and live route preview"
          className="flex flex-col gap-5"
        >
          <RoutingPolicyBar
            policy={routingPolicy}
            onUpdatePolicy={async (args) => {
              await updateRoutingPolicy({ ...args, ownerSecret });
            }}
          />

          {routePreviewLoading || routePreview === undefined ? (
            <RoutePreviewSkeleton />
          ) : (
            <div className="core-panel">
              <div className="core-panel-head">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="core-panel-title">Route preview</h2>
                  <Badge variant="outline">
                    {formatPolicyLabel(routePreview.strategy)}
                  </Badge>
                  {routePreview.quickFallbackMs !== null && (
                    <Badge variant="outline" className="tabular-nums">
                      {formatBootStallFallback(routePreview.quickFallbackMs, {
                        capitalize: true,
                      })}
                    </Badge>
                  )}
                  <InlineRefreshingHint active={routePreviewRefreshing} />
                </div>
                <span className="font-mono text-[12px] text-[var(--core-mute)]">
                  {routePreview.reason}
                </span>
              </div>

              {routePreview.candidates.length === 0 ? (
                <div className="p-4">
                  <Alert variant="destructive">
                    <AlertDescription>{routePreview.reason}</AlertDescription>
                  </Alert>
                </div>
              ) : (
                <div
                  role="list"
                  aria-label="Eligible candidate order"
                  className="divide-y divide-[var(--core-line)]"
                >
                  {routePreview.candidates.map((candidate, index) => {
                    const isPrimary = index === 0;
                    const isByok = isByokTarget(
                      candidate.providerId,
                      byokProviders,
                    );
                    return (
                      <div
                        key={candidate.providerId}
                        role="listitem"
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="tabular-nums font-mono font-semibold text-[var(--core-accent)]">
                            {index + 1}.
                          </span>
                          <span className="text-[14px] font-semibold text-[var(--core-fg)]">
                            {candidate.providerName}
                          </span>
                          <span className="font-mono text-[var(--core-mute)]">
                            ({candidate.providerId})
                          </span>
                          {isPrimary && (
                            <Badge variant="secondary">Primary</Badge>
                          )}
                          {isByok && <Badge variant="outline">BYOK</Badge>}
                        </div>

                        <div className="tabular-nums flex flex-wrap items-center gap-3 font-mono text-[12px] text-[var(--core-mute)]">
                          <span>~${candidate.estimatedCostUsd.toFixed(6)}</span>
                          <span>·</span>
                          <span>~{candidate.expectedBootMs}ms boot</span>
                          <span>·</span>
                          <span className="font-semibold text-[var(--core-fg)]">
                            ~{candidate.expectedTotalMs}ms total
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>
      </SectionErrorBoundary>

      <SectionErrorBoundary title="API keys manager unavailable">
        <section aria-label="API keys" className="core-panel">
          <div className="core-panel-head">
            <div className="flex items-center gap-2.5">
              <h2 className="core-panel-title">API keys</h2>
              <InlineRefreshingHint active={apiKeysRefreshing} />
            </div>
            <span className="font-mono text-[12px] text-[var(--core-mute)]">
              SHA-256 hashed Bearer tokens
            </span>
          </div>

          <div className="flex flex-col gap-4 p-4">
            <p className="text-[13px] text-[var(--core-mute)]">
              Issue Bearer tokens private to this browser workspace. Keys are
              hashed with SHA-256 before storage, and SDK/BYOK sandboxes default
              to private (pass{" "}
              <code className="font-mono">visibility: &quot;public&quot;</code>{" "}
              to share on the read-only demo feed).
            </p>

            <form
              onSubmit={(event) => {
                void handleCreateKey(event);
              }}
              className="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_auto]"
            >
              <Input
                ref={keyNameInputRef}
                name="apiKeyLabel"
                autoComplete="off"
                spellCheck={false}
                aria-label="API key label"
                value={keyName}
                onChange={(event) => {
                  setKeyName(event.target.value);
                  if (keyError) setKeyError(null);
                }}
                placeholder="ci-agent or cursor-local"
                maxLength={80}
                className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
              />
              <button
                type="submit"
                aria-busy={creatingKey}
                disabled={creatingKey}
                className="core-cta"
              >
                <PlusIcon className="h-4 w-4" aria-hidden="true" />
                <span>{creatingKey ? "Generating…" : "Generate API key"}</span>
              </button>
            </form>

            {keyError && (
              <Alert variant="destructive">
                <AlertDescription>{keyError}</AlertDescription>
              </Alert>
            )}

            {copyError && (
              <Alert variant="destructive">
                <AlertDescription>{copyError}</AlertDescription>
              </Alert>
            )}

            {createdKey && (
              <div
                role="region"
                aria-label="Newly generated API key"
                className="flex flex-col gap-3 rounded-[8px] border border-[var(--core-segment-active-border)] bg-[var(--core-segment-active-bg)] p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <KeyRoundIcon
                      className="h-4 w-4 text-[var(--core-accent)]"
                      aria-hidden="true"
                    />
                    <span className="text-sm font-semibold text-[var(--core-fg)]">
                      {createdKey.name}
                    </span>
                    <Badge variant="secondary">New key</Badge>
                    {createdKey.scopes.map((scope) => (
                      <Badge key={scope} variant="outline">
                        {scope}
                      </Badge>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="core-btn-secondary min-h-11 px-3.5 sm:min-h-9"
                    onClick={() => {
                      void handleCopy("rawKey", createdKey.rawKey);
                    }}
                  >
                    {copiedTarget === "rawKey" ? (
                      <CheckIcon className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <CopyIcon className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>
                      {copiedTarget === "rawKey" ? "Copied" : "Copy key"}
                    </span>
                  </button>
                </div>

                <div className="core-terminal overflow-x-auto overscroll-x-contain px-3.5 py-2.5 font-mono text-[13px] select-all">
                  {createdKey.rawKey}
                </div>

                <p className="text-xs text-[var(--core-mute)]">
                  Shown once. Store safely; Kubik stores only a SHA-256 hash.
                </p>
              </div>
            )}

            <div className="border-t border-[var(--core-line)] pt-4">
              {apiKeysLoading || apiKeys === undefined ? (
                <div className="divide-y divide-[var(--core-line)] overflow-hidden rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)]">
                  {[0, 1].map((slot) => (
                    <div
                      key={slot}
                      className="flex items-center justify-between gap-3 px-4 py-3"
                    >
                      <div className="flex flex-col gap-1.5">
                        <Skeleton className="h-4 w-44" />
                        <Skeleton className="h-3.5 w-56" />
                      </div>
                      <Skeleton className="h-8 w-16 rounded-[5px]" />
                    </div>
                  ))}
                </div>
              ) : apiKeys.length === 0 ? (
                <EmptyState
                  title="No API keys created yet"
                  description="Generate an API key above to authenticate external @kubik-dev/sdk or HTTP clients against this workspace."
                  className="flex flex-col items-start gap-1.5 py-2"
                />
              ) : (
                <div
                  role="list"
                  aria-label="Issued API keys"
                  className="divide-y divide-[var(--core-line)] overflow-hidden rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)]"
                >
                  {apiKeys.map((apiKey) => {
                    const isRevoked = apiKey.revokedAt !== null;
                    const isRevoking = revokingKeyId === apiKey._id;

                    return (
                      <div
                        key={apiKey._id}
                        role="listitem"
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                      >
                        <div className="flex flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-[14px] font-semibold text-[var(--core-fg)]">
                              {apiKey.name}
                            </span>
                            <span className="font-mono text-[var(--core-mute)]">
                              {apiKey.prefix}…
                            </span>
                            <span
                              className="font-mono text-[12px] font-semibold"
                              style={{
                                color: isRevoked
                                  ? "var(--status-err)"
                                  : "var(--status-ok)",
                              }}
                            >
                              {isRevoked ? "Revoked" : "Active"}
                            </span>
                            {apiKey.scopes.map((scope) => (
                              <Badge key={scope} variant="outline">
                                {scope}
                              </Badge>
                            ))}
                          </div>

                          <div className="tabular-nums flex flex-wrap items-center gap-2 font-mono text-[12px] text-[var(--core-mute)]">
                            <span>
                              Created: {formatTimestamp(apiKey.createdAt)}
                            </span>
                            <span>·</span>
                            <span>
                              Last used:{" "}
                              {apiKey.lastUsedAt !== null
                                ? formatTimestamp(apiKey.lastUsedAt)
                                : "Never"}
                            </span>
                          </div>
                        </div>

                        {!isRevoked &&
                          (revokeConfirm.isArmed(apiKey._id) && !isRevoking ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <button
                                type="button"
                                autoFocus
                                className="core-chip-btn min-h-11 sm:min-h-8"
                                aria-label={`Cancel revoking API key ${apiKey.name}`}
                                onClick={() => revokeConfirm.cancel()}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="inline-flex min-h-11 items-center rounded-[5px] border border-[var(--status-err)] bg-[var(--core-paper)] px-2.5 text-[12px] font-semibold text-[var(--status-err)] transition-opacity hover:opacity-80 sm:min-h-8"
                                aria-label={`Confirm revoke API key ${apiKey.name}`}
                                onClick={() => {
                                  void handleRevokeKey(apiKey._id);
                                }}
                              >
                                Confirm revoke
                              </button>
                            </div>
                          ) : (
                            <button
                              ref={(element) => {
                                revokeConfirm.registerTrigger(
                                  apiKey._id,
                                  element,
                                );
                              }}
                              type="button"
                              className="core-chip-btn min-h-11 sm:min-h-8"
                              disabled={isRevoking}
                              aria-label={`Revoke API key ${apiKey.name}`}
                              onClick={() => {
                                revokeConfirm.arm(apiKey._id);
                              }}
                            >
                              {isRevoking ? "Revoking…" : "Revoke"}
                            </button>
                          ))}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <span className="font-semibold text-[var(--core-fg)]">
                    Operator keys with full{" "}
                    <code className="font-mono">sessions</code> scope (CLI)
                  </span>
                  <span className="text-[var(--core-mute)]">
                    Keys created here get{" "}
                    <code className="font-mono">runs, sessions:demo</code>.
                    Create a full-scope key with the Convex CLI:
                  </span>
                </div>
                <button
                  type="button"
                  className="core-chip-btn min-h-11 sm:min-h-8"
                  onClick={() => {
                    void handleCopy("operatorCli", operatorCliSnippet);
                  }}
                >
                  {copiedTarget === "operatorCli" ? (
                    <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {copiedTarget === "operatorCli" ? "Copied" : "Copy CLI"}
                  </span>
                </button>
              </div>
              <pre className="mt-2 overflow-x-auto overscroll-x-contain rounded-[4px] border border-[var(--core-line)] bg-[var(--core-surface)] px-3 py-2 font-mono text-[12px] text-[var(--core-fg)]">
                <code>{operatorCliSnippet}</code>
              </pre>
            </div>
          </div>
        </section>
      </SectionErrorBoundary>

      <section
        aria-label="Connected TypeScript SDK quickstart"
        className="core-panel"
      >
        <div className="core-panel-head">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="core-panel-title">
              Connected TypeScript SDK quickstart
            </h2>
            <div
              className="core-segment"
              role="group"
              aria-label="SDK quickstart mode"
            >
              <button
                type="button"
                aria-pressed={sdkTab === "runs"}
                onClick={() => setSdkTab("runs")}
              >
                Runs &amp; Races
              </button>
              <button
                type="button"
                aria-pressed={sdkTab === "sessions"}
                onClick={() => setSdkTab("sessions")}
              >
                Sessions
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-[13px] text-[var(--core-mute)]">
              Streams live into Mission Control with an SDK badge
            </span>
            {onOpenDocs &&
              (() => {
                const targetSlug: DocSlug =
                  sdkTab === "sessions" ? "sessions" : "api";
                return (
                  <a
                    href={`/docs/${targetSlug}`}
                    className="core-btn-secondary min-h-11 px-3 text-[13px] sm:min-h-8"
                    onClick={(event) => {
                      if (!isPlainLeftClick(event)) return;
                      event.preventDefault();
                      onOpenDocs(targetSlug);
                    }}
                  >
                    <BookOpenIcon className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Full docs</span>
                  </a>
                );
              })()}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-2">
          <div className="core-terminal flex flex-col">
            <div className="core-term-head">
              <span className="font-mono text-[13px] font-medium">
                TypeScript SDK (Bun / Node)
              </span>
              <button
                type="button"
                className="core-term-btn"
                aria-label={
                  copiedTarget === "sdkSnippet"
                    ? "Copied: TypeScript SDK"
                    : "Copy snippet: TypeScript SDK"
                }
                onClick={() => {
                  void handleCopy("sdkSnippet", activeSdkSnippet);
                }}
              >
                {copiedTarget === "sdkSnippet" ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {copiedTarget === "sdkSnippet" ? "Copied" : "Copy snippet"}
                </span>
              </button>
            </div>
            <pre className="overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed">
              <code>{activeSdkSnippet}</code>
            </pre>
          </div>

          <div className="core-terminal flex flex-col">
            <div className="core-term-head">
              <span className="font-mono text-[13px] font-medium">
                HTTP API (curl)
              </span>
              <button
                type="button"
                className="core-term-btn"
                aria-label={
                  copiedTarget === "curlSnippet"
                    ? "Copied: curl"
                    : "Copy snippet: curl"
                }
                onClick={() => {
                  void handleCopy("curlSnippet", curlSnippet);
                }}
              >
                {copiedTarget === "curlSnippet" ? (
                  <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>
                  {copiedTarget === "curlSnippet" ? "Copied" : "Copy snippet"}
                </span>
              </button>
            </div>
            <pre className="flex-1 overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed">
              <code>{curlSnippet}</code>
            </pre>
          </div>
        </div>
      </section>
    </main>
  );
}
