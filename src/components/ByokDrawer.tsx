import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ShieldCheckIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  getActiveByokProviders,
  type ByokProviderId,
  type SessionByokCredentials,
} from "@/lib/byok";

const BYOK_PROVIDER_LABELS: Record<ByokProviderId, string> = {
  daytona: "Daytona (BYOK)",
  blaxel: "Blaxel (BYOK)",
  instabox: "InstaBox (BYOK)",
  boxd: "Boxd (BYOK)",
};

export interface ByokDrawerProps {
  open: boolean;
  credentials: SessionByokCredentials;
  onSave: (creds: SessionByokCredentials) => void;
  onClear: () => void;
  onClose: () => void;
}

function ByokDrawerPanel({
  credentials,
  onSave,
  onClear,
  onClose,
}: Omit<ByokDrawerProps, "open">) {
  const daytonaId = useId();
  const blaxelKeyId = useId();
  const blaxelWorkspaceId = useId();
  const instaboxKeyId = useId();
  const boxdKeyId = useId();
  const boxdRegionId = useId();
  const firstInputRef = useRef<HTMLInputElement | null>(null);

  const [daytonaApiKey, setDaytonaApiKey] = useState(
    credentials.daytonaApiKey ?? "",
  );
  const [blaxelApiKey, setBlaxelApiKey] = useState(
    credentials.blaxelApiKey ?? "",
  );
  const [blaxelWorkspace, setBlaxelWorkspace] = useState(
    credentials.blaxelWorkspace ?? "",
  );
  const [instaboxApiKey, setInstaboxApiKey] = useState(
    credentials.instaboxApiKey ?? "",
  );
  const [boxdApiKey, setBoxdApiKey] = useState(credentials.boxdApiKey ?? "");
  const [boxdRegion, setBoxdRegion] = useState(credentials.boxdRegion ?? "");

  useEffect(() => {
    firstInputRef.current?.focus();
  }, []);

  const draftCreds: SessionByokCredentials = {
    daytonaApiKey: daytonaApiKey.trim() || undefined,
    blaxelApiKey: blaxelApiKey.trim() || undefined,
    blaxelWorkspace: blaxelWorkspace.trim() || undefined,
    instaboxApiKey: instaboxApiKey.trim() || undefined,
    boxdApiKey: boxdApiKey.trim() || undefined,
    boxdRegion: boxdRegion.trim() || undefined,
  };
  const draftActive = getActiveByokProviders(draftCreds);
  const partialBlaxel =
    Boolean(blaxelApiKey.trim()) !== Boolean(blaxelWorkspace.trim());

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    onSave(draftCreds);
  }

  function handleClear() {
    setDaytonaApiKey("");
    setBlaxelApiKey("");
    setBlaxelWorkspace("");
    setInstaboxApiKey("");
    setBoxdApiKey("");
    setBoxdRegion("");
    onClear();
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-black/45 backdrop-blur-xs dark:bg-black/65"
      />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="byok-drawer-title"
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[var(--core-line)] bg-[var(--core-surface)] text-[var(--core-fg)] shadow-xl"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--core-line)] px-5 py-4">
          <div>
            <div className="core-kicker mb-1.5">Session credentials</div>
            <div className="flex items-center gap-2.5">
              <h2
                id="byok-drawer-title"
                className="font-display text-2xl font-[550] leading-none tracking-[-0.03em] text-[var(--core-fg)]"
              >
                BYOK Keys
              </h2>
              <Badge variant="outline">Session only</Badge>
            </div>
          </div>

          <button
            type="button"
            className="core-btn-secondary min-h-11 px-3 sm:min-h-10"
            aria-label="Close BYOK drawer"
            onClick={onClose}
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>

        <form
          onSubmit={handleSubmit}
          className="flex flex-1 flex-col justify-between overflow-y-auto p-5"
        >
          <div className="flex flex-col gap-5">
            <div className="flex items-start gap-2.5 rounded-[8px] border border-[var(--core-line)] bg-[var(--core-paper)] p-3.5 text-xs leading-relaxed text-[var(--core-mute)]">
              <ShieldCheckIcon
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--core-accent)]"
                aria-hidden="true"
              />
              <span>
                Credentials stay strictly in browser sessionStorage for this
                tab, are forwarded per request in memory, and are never
                persisted in Convex database tables, run logs, or scheduled
                arguments.
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-mono text-[12px] text-[var(--core-mute)]">
                Unlocked providers:
              </span>
              {draftActive.length === 0 ? (
                <Badge variant="outline">None active</Badge>
              ) : (
                draftActive.map((provider) => (
                  <Badge key={provider} variant="secondary">
                    {BYOK_PROVIDER_LABELS[provider]}
                  </Badge>
                ))
              )}
            </div>

            <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor={daytonaId}
                  className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                >
                  <span>Daytona API key</span>
                  <span className="font-mono text-[var(--core-mute)]">
                    DAYTONA_API_KEY
                  </span>
                </label>
                <Input
                  ref={firstInputRef}
                  id={daytonaId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={daytonaApiKey}
                  onChange={(event) => {
                    setDaytonaApiKey(event.target.value);
                  }}
                  placeholder="dtn_..."
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={blaxelKeyId}
                    className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                  >
                    <span>Blaxel API key</span>
                    <span className="font-mono text-[var(--core-mute)]">
                      BL_API_KEY
                    </span>
                  </label>
                  <Input
                    id={blaxelKeyId}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={blaxelApiKey}
                    onChange={(event) => {
                      setBlaxelApiKey(event.target.value);
                    }}
                    placeholder="bl_..."
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={blaxelWorkspaceId}
                    className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                  >
                    <span>Blaxel workspace</span>
                    <span className="font-mono text-[var(--core-mute)]">
                      BL_WORKSPACE
                    </span>
                  </label>
                  <Input
                    id={blaxelWorkspaceId}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={blaxelWorkspace}
                    onChange={(event) => {
                      setBlaxelWorkspace(event.target.value);
                    }}
                    placeholder="my-workspace"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>
              </div>

              {partialBlaxel && (
                <p
                  role="status"
                  className="text-xs"
                  style={{ color: "var(--status-warn)" }}
                >
                  Enter both BL_API_KEY and BL_WORKSPACE to unlock Blaxel BYOK
                  runs.
                </p>
              )}

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <label
                  htmlFor={instaboxKeyId}
                  className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                >
                  <span>InstaBox API key</span>
                  <span className="font-mono text-[var(--core-mute)]">
                    INSTABOX_API_KEY
                  </span>
                </label>
                <Input
                  id={instaboxKeyId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={instaboxApiKey}
                  onChange={(event) => {
                    setInstaboxApiKey(event.target.value);
                  }}
                  placeholder="ibk_..."
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={boxdKeyId}
                    className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                  >
                    <span>Boxd API key</span>
                    <span className="font-mono text-[var(--core-mute)]">
                      BOXD_API_KEY
                    </span>
                  </label>
                  <Input
                    id={boxdKeyId}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={boxdApiKey}
                    onChange={(event) => {
                      setBoxdApiKey(event.target.value);
                    }}
                    placeholder="bxd_..."
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={boxdRegionId}
                    className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                  >
                    <span>Boxd region (optional)</span>
                    <span className="font-mono text-[var(--core-mute)]">
                      BOXD_REGION
                    </span>
                  </label>
                  <Input
                    id={boxdRegionId}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={boxdRegion}
                    onChange={(event) => {
                      setBoxdRegion(event.target.value);
                    }}
                    placeholder="fra or nyc"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--core-line)] pt-4">
            <button
              type="button"
              className="core-btn-secondary"
              onClick={handleClear}
            >
              Clear keys
            </button>

            <button type="submit" className="core-cta">
              Save session keys
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function ByokDrawer({
  open,
  credentials,
  onSave,
  onClear,
  onClose,
}: ByokDrawerProps) {
  useEffect(() => {
    if (!open) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <ByokDrawerPanel
      credentials={credentials}
      onSave={onSave}
      onClear={onClear}
      onClose={onClose}
    />
  );
}
