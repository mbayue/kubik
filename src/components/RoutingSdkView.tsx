import { useId, useMemo, useRef, useState, type FormEvent } from "react";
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
import { handleTabListKeyDown, focusOnFinePointer } from "@/lib/keyboard";
import { isPlainLeftClick } from "@/lib/navigation";
import { formatMs } from "@/lib/numberFormat";
import { useOwnerSecret } from "@/lib/owner";
import {
  formatUsd,
  getConvexHttpBaseUrl,
  isByokTarget,
} from "@/lib/runDisplay";
import { useUrlTab } from "@/lib/urlHistory";
import { parseSdkTabSearch, sdkTabSearchUpdates } from "@/lib/urlState";
import { useConfirmWindow } from "@/lib/useConfirmWindow";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { useStableQuery } from "@/lib/useStableQuery";
import { ProviderFlag } from "./ProviderFlag";
import { RoutingPolicyBar } from "./RoutingPolicyBar";
import { PageBand } from "@/components/PageBand";

type CopyTarget = "rawKey" | "operatorCli" | "sdkSnippet" | "curlSnippet";

type KeyError = {
  message: string;
  isLabelValidation: boolean;
};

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
  const [keyError, setKeyError] = useState<KeyError | null>(null);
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
  const sdkId = useId();
  const keyErrorId = useId();
  const { tab: sdkTab, selectTab: selectSdkTab } = useUrlTab(
    "routing",
    parseSdkTabSearch,
    sdkTabSearchUpdates,
  );
  const {
    copiedKey: copiedTarget,
    copyError,
    copy: handleCopy,
  } = useCopyFeedback<CopyTarget>({
    resetMs: 2000,
    errorMessage: "Clipboard access unavailable. Copy the text manually.",
  });

  const inactiveSdkTab = sdkTab === "runs" ? "sessions" : "runs";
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
  providers: ["daytona", "blaxel", "instabox", "vercel"],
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

  const slowestCandidateMs = Math.max(
    1,
    ...(routePreview?.candidates ?? []).map(
      (candidate) => candidate.expectedTotalMs,
    ),
  );

  async function handleCreateKey(event: FormEvent) {
    event.preventDefault();
    const trimmed = keyName.trim();
    if (!trimmed) {
      setKeyError({
        message: "Enter a label before generating an API key.",
        isLabelValidation: true,
      });
      keyNameInputRef.current?.focus();
      return;
    }

    setCreatingKey(true);
    setKeyError(null);
    try {
      const issued = await createApiKey({ name: trimmed, ownerSecret });
      setCreatedKey(issued);
      setKeyName("");
    } catch (error) {
      setKeyError({
        message:
          error instanceof Error
            ? error.message
            : "Failed to generate API key. Try again.",
        isLabelValidation: false,
      });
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
      setKeyError({
        message:
          error instanceof Error
            ? error.message
            : "Failed to revoke API key. Try again.",
        isLabelValidation: false,
      });
    } finally {
      setRevokingKeyId((prev) => (prev === apiKeyId ? null : prev));
    }
  }

  return (
    <main
      id="main-content"
      tabIndex={-1}
      className="core-wrap core-page-shell flex flex-col gap-6 pb-10"
    >
      <PageBand>
        <div>
          <h1 className="core-workspace-h1">Routing &amp; SDK</h1>
          <p className="mt-2 max-w-[60ch] text-[17px] text-[var(--core-mute)]">
            Set the Routing Policy, create API keys, and connect Bun or Node
            agents.
          </p>
        </div>

        <div className="flex flex-col gap-0.5 lg:shrink-0">
          <span className="core-label font-sans">HTTP endpoint</span>
          <strong
            translate="no"
            className="font-mono text-[17px] font-semibold break-all sm:break-normal"
          >
            {httpBaseUrl}
          </strong>
        </div>
      </PageBand>

      <SectionErrorBoundary title="Routing policy and preview unavailable">
        <section
          aria-label="Routing policy and live route preview"
          className="grid grid-cols-1 items-start gap-5 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]"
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
                  <InlineRefreshingHint active={routePreviewRefreshing} />
                </div>
                <span className="text-[14px] text-[var(--core-mute)]">
                  Estimated time and cost, in the order they are tried
                </span>
              </div>

              {routePreview.candidates.length === 0 ? (
                <div className="p-4">
                  <Alert variant="destructive">
                    <AlertDescription>{routePreview.reason}</AlertDescription>
                  </Alert>
                </div>
              ) : (
                <ul
                  aria-label="Eligible candidate order"
                  className="flex flex-col px-2 pb-3"
                >
                  {routePreview.candidates.map((candidate, index) => {
                    const isPrimary = index === 0;
                    const isByok = isByokTarget(
                      candidate.providerId,
                      byokProviders,
                    );
                    return (
                      <li
                        key={candidate.providerId}
                        className={`grid grid-cols-[1.25rem_auto_minmax(0,1fr)_auto] items-center gap-x-3 rounded-[4px] px-3 py-3 ${
                          isPrimary ? "bg-[var(--core-selected)]" : ""
                        }`}
                      >
                        <span className="text-[17px] font-semibold tabular-nums">
                          {index + 1}
                        </span>
                        <ProviderFlag providerId={candidate.providerId} />
                        <span className="min-w-0">
                          <span className="block truncate text-[16px] leading-tight font-semibold">
                            {candidate.providerName}
                          </span>
                          {(isPrimary || isByok) && (
                            <span className="text-[13px] leading-tight">
                              {[
                                isPrimary && "Gets the next Run",
                                isByok && "Your key",
                              ]
                                .filter(Boolean)
                                .join(", ")}
                            </span>
                          )}
                        </span>
                        <span className="text-right text-[14px] leading-tight tabular-nums">
                          <strong className="block">
                            {formatMs(candidate.expectedTotalMs)}
                          </strong>
                          <span className="text-[13px] text-[var(--core-mute)]">
                            {formatUsd(candidate.estimatedCostUsd)}
                          </span>
                        </span>
                        <span
                          aria-hidden="true"
                          className="time-bar col-span-2 col-start-3 mt-2"
                        >
                          <span
                            className="time-boot"
                            style={{
                              width: `${(candidate.expectedBootMs / slowestCandidateMs) * 100}%`,
                            }}
                          />
                          <span
                            className="time-exec"
                            style={{
                              width: `${(Math.max(0, candidate.expectedTotalMs - candidate.expectedBootMs) / slowestCandidateMs) * 100}%`,
                            }}
                          />
                        </span>
                      </li>
                    );
                  })}
                </ul>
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
          </div>

          <div className="flex flex-col gap-5 px-5 pb-5">
            <p className="text-[13px] text-[var(--core-mute)]">
              Keys are stored as SHA-256 hashes and stay private to this browser
              workspace. SDK and BYOK sandboxes default to private (pass{" "}
              <code translate="no" className="font-mono">
                visibility: &quot;public&quot;
              </code>{" "}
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
                aria-invalid={Boolean(keyError?.isLabelValidation)}
                aria-describedby={
                  keyError?.isLabelValidation ? keyErrorId : undefined
                }
                autoComplete="off"
                spellCheck={false}
                aria-label="API key label"
                value={keyName}
                onChange={(event) => {
                  setKeyName(event.target.value);
                  if (keyError) setKeyError(null);
                }}
                placeholder="ci-agent…"
                maxLength={80}
                className="min-h-11 font-mono text-sm"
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
                <AlertDescription id={keyErrorId}>
                  {keyError.message}
                </AlertDescription>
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
                className="flex flex-col gap-3 rounded-[4px] border border-[var(--signal)] bg-[var(--core-selected)] p-4"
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
                    <span className="text-[13px] text-[var(--core-mute)]">
                      {createdKey.scopes.join(", ")}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="core-btn-secondary"
                    data-size="sm"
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

                <div
                  role="region"
                  aria-label="API key value"
                  tabIndex={0}
                  translate="no"
                  data-scroll="x"
                  className="core-terminal overscroll-x-contain px-3.5 py-2.5 font-mono text-[13px] select-all"
                >
                  {createdKey.rawKey}
                </div>

                <p className="text-[13px] text-[var(--core-mute)]">
                  Shown once. Store safely; Kubik stores only a SHA-256 hash.
                </p>
              </div>
            )}

            <div className="border-t border-[var(--core-line)] pt-4">
              {apiKeysLoading || apiKeys === undefined ? (
                <div
                  role="status"
                  aria-busy="true"
                  aria-label="API keys loading"
                >
                  <Skeleton className="h-[123px] w-full rounded-[4px]" />
                </div>
              ) : apiKeys.length === 0 ? (
                <EmptyState
                  title="No API keys created yet"
                  description="Generate an API key above to authenticate external @kubik-dev/sdk or HTTP clients against this workspace."
                  className="flex flex-col items-start gap-1.5 py-2"
                />
              ) : (
                <ul
                  aria-label="Issued API keys"
                  className="divide-y divide-[var(--core-line)] overflow-hidden rounded-[4px] bg-[var(--core-paper)]"
                >
                  {apiKeys.map((apiKey) => {
                    const isRevoked = apiKey.revokedAt !== null;
                    const isRevoking = revokingKeyId === apiKey._id;

                    return (
                      <li
                        key={apiKey._id}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[13px]"
                      >
                        <div className="flex min-w-0 flex-col gap-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="min-w-0 text-[14px] font-semibold wrap-anywhere text-[var(--core-fg)]">
                              {apiKey.name}
                            </span>
                            <span
                              translate="no"
                              className="font-mono text-[var(--core-mute)]"
                            >
                              {apiKey.prefix}…
                            </span>
                            <span
                              className="text-[13px] font-semibold"
                              style={{
                                color: isRevoked
                                  ? "var(--status-err)"
                                  : "var(--status-ok)",
                              }}
                            >
                              {isRevoked ? "Revoked" : "Active"}
                            </span>
                            <span className="text-[13px] text-[var(--core-mute)]">
                              {apiKey.scopes.join(", ")}
                            </span>
                          </div>

                          <div className="tabular-nums flex flex-wrap items-center gap-2 text-[13px] text-[var(--core-mute)]">
                            <span>
                              Created: {formatTimestamp(apiKey.createdAt)}
                            </span>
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
                                ref={focusOnFinePointer}
                                className="core-chip-btn"
                                aria-label={`Cancel revoking API key ${apiKey.name}`}
                                onClick={() => revokeConfirm.cancel()}
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="core-btn-secondary"
                                data-size="sm"
                                data-tone="danger"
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
                              className="core-btn-secondary"
                              data-size="sm"
                              disabled={isRevoking}
                              aria-label={`Revoke API key ${apiKey.name}`}
                              onClick={() => {
                                revokeConfirm.arm(apiKey._id);
                              }}
                            >
                              {isRevoking ? "Revoking…" : "Revoke"}
                            </button>
                          ))}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="border-t border-[var(--core-line)] pt-4 text-[13px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <span className="font-semibold text-[var(--core-fg)]">
                    Operator keys with full{" "}
                    <code translate="no" className="font-mono">
                      sessions
                    </code>{" "}
                    scope (CLI)
                  </span>
                  <span className="text-[var(--core-mute)]">
                    Keys created here get{" "}
                    <code translate="no" className="font-mono">
                      runs, sessions:demo
                    </code>
                    . Create a full-scope key with the Convex CLI:
                  </span>
                </div>
                <button
                  type="button"
                  className="core-chip-btn"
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
              <pre
                tabIndex={0}
                translate="no"
                className="mt-2 overflow-x-auto overscroll-x-contain rounded-[4px] bg-[var(--core-paper)] px-3.5 py-2.5 font-mono text-[13px] text-[var(--core-fg)]"
              >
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
            <h2 className="core-panel-title">SDK quickstart</h2>
            <div
              className="core-segment"
              role="tablist"
              onKeyDown={handleTabListKeyDown}
              aria-label="SDK quickstart mode"
            >
              <button
                type="button"
                role="tab"
                id={sdkId + "-tab-runs"}
                aria-controls={sdkId + "-panel-runs"}
                aria-selected={sdkTab === "runs"}
                tabIndex={sdkTab === "runs" ? 0 : -1}
                onClick={() => selectSdkTab("runs")}
              >
                Runs &amp; Races
              </button>
              <button
                type="button"
                role="tab"
                id={sdkId + "-tab-sessions"}
                aria-controls={sdkId + "-panel-sessions"}
                aria-selected={sdkTab === "sessions"}
                tabIndex={sdkTab === "sessions" ? 0 : -1}
                onClick={() => selectSdkTab("sessions")}
              >
                Sessions
              </button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {onOpenDocs &&
              (() => {
                const targetSlug: DocSlug =
                  sdkTab === "sessions" ? "sessions" : "api";
                return (
                  <a
                    href={`/docs/${targetSlug}`}
                    className="core-btn-secondary"
                    data-size="sm"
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

        <div
          role="tabpanel"
          id={sdkId + "-panel-" + inactiveSdkTab}
          aria-labelledby={sdkId + "-tab-" + inactiveSdkTab}
          hidden
        />
        <div
          role="tabpanel"
          id={sdkId + "-panel-" + sdkTab}
          aria-labelledby={sdkId + "-tab-" + sdkTab}
          tabIndex={0}
          className="grid grid-cols-1 gap-4 px-5 pb-5 lg:grid-cols-2"
        >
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
            <pre
              tabIndex={0}
              translate="no"
              className="overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed"
            >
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
            <pre
              tabIndex={0}
              translate="no"
              className="flex-1 overflow-x-auto overscroll-x-contain p-4 font-mono text-[13px] leading-relaxed"
            >
              <code>{curlSnippet}</code>
            </pre>
          </div>
        </div>
      </section>
      <span role="status" className="sr-only">
        {copiedTarget ? "Copied to clipboard." : ""}
      </span>
    </main>
  );
}
