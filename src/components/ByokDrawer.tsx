import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ShieldCheckIcon, XIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import {
  getActiveByokProviders,
  type ByokProviderId,
  type SessionByokCredentials,
} from "@/lib/byok";
import { useConfirmWindow } from "@/lib/useConfirmWindow";

const BYOK_PROVIDER_LABELS: Record<ByokProviderId, string> = {
  daytona: "Daytona (BYOK)",
  blaxel: "Blaxel (BYOK)",
  instabox: "InstaBox (BYOK)",
  boxd: "Boxd (BYOK)",
  luxor: "Luxor (BYOK)",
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
  const luxorKeyId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const onCloseRef = useRef(onClose);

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
  const [luxorApiKey, setLuxorApiKey] = useState(credentials.luxorApiKey ?? "");
  const clearConfirm = useConfirmWindow<true>({
    resetMs: 5000,
    getFallbackFocus: () => firstInputRef.current,
  });

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const previousActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    firstInputRef.current?.focus();

    function getFocusableElements(): HTMLElement[] {
      const root = dialogRef.current;
      if (!root) return [];
      const candidates = root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      );
      return Array.from(candidates).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") {
        return;
      }

      const focusables = getFocusableElements();
      if (focusables.length === 0) {
        event.preventDefault();
        dialogRef.current?.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (
          active === first ||
          active === dialogRef.current ||
          !dialogRef.current?.contains(active)
        ) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        active === last ||
        active === dialogRef.current ||
        !dialogRef.current?.contains(active)
      ) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = prevOverflow;
      if (previousActive && previousActive.isConnected) {
        previousActive.focus();
      }
    };
  }, []);

  const draftCreds: SessionByokCredentials = {
    daytonaApiKey: daytonaApiKey.trim() || undefined,
    blaxelApiKey: blaxelApiKey.trim() || undefined,
    blaxelWorkspace: blaxelWorkspace.trim() || undefined,
    instaboxApiKey: instaboxApiKey.trim() || undefined,
    boxdApiKey: boxdApiKey.trim() || undefined,
    boxdRegion: boxdRegion.trim() || undefined,
    luxorApiKey: luxorApiKey.trim() || undefined,
  };
  const draftActive = getActiveByokProviders(draftCreds);
  const hasAnyDraftOrSaved = Boolean(
    daytonaApiKey.trim() ||
      blaxelApiKey.trim() ||
      blaxelWorkspace.trim() ||
      instaboxApiKey.trim() ||
      boxdApiKey.trim() ||
      boxdRegion.trim() ||
      luxorApiKey.trim() ||
      Object.values(credentials).some((val) => Boolean(val?.trim())),
  );
  const partialBlaxel =
    Boolean(blaxelApiKey.trim()) !== Boolean(blaxelWorkspace.trim());

  function updateField(setter: (value: string) => void, value: string) {
    setter(value);
    if (clearConfirm.pending !== null) {
      clearConfirm.cancel();
    }
  }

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
    setLuxorApiKey("");
    clearConfirm.cancel();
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
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="byok-drawer-title"
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[var(--core-line)] bg-[var(--core-surface)] text-[var(--core-fg)] shadow-xl outline-none"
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
          className="flex flex-1 flex-col justify-between overflow-y-auto overscroll-contain p-5"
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
                    updateField(setDaytonaApiKey, event.target.value);
                  }}
                  placeholder="dtn_…"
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
                      updateField(setBlaxelApiKey, event.target.value);
                    }}
                    placeholder="bl_…"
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
                      updateField(setBlaxelWorkspace, event.target.value);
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
                    updateField(setInstaboxApiKey, event.target.value);
                  }}
                  placeholder="ibk_…"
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
                      updateField(setBoxdApiKey, event.target.value);
                    }}
                    placeholder="bxd_…"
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
                      updateField(setBoxdRegion, event.target.value);
                    }}
                    placeholder="fra or nyc"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <label
                  htmlFor={luxorKeyId}
                  className="flex items-center justify-between text-xs font-medium text-[var(--core-fg)]"
                >
                  <span>Luxor API key</span>
                  <span className="font-mono text-[var(--core-mute)]">
                    LUXOR_API_KEY
                  </span>
                </label>
                <Input
                  id={luxorKeyId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={luxorApiKey}
                  onChange={(event) => {
                    updateField(setLuxorApiKey, event.target.value);
                  }}
                  placeholder="lx_…"
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--core-line)] pt-4">
            {clearConfirm.isArmed(true) ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  autoFocus
                  className="core-chip-btn min-h-11 sm:min-h-10"
                  onClick={() => clearConfirm.cancel()}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="inline-flex min-h-11 items-center rounded-[6px] border border-[var(--status-err)] bg-[var(--core-paper)] px-3.5 text-[13px] font-semibold text-[var(--status-err)] transition-opacity hover:opacity-80 sm:min-h-10"
                  aria-label="Confirm clearing all session BYOK keys"
                  onClick={handleClear}
                >
                  Confirm clear?
                </button>
              </div>
            ) : (
              <button
                ref={(element) => {
                  clearConfirm.registerTrigger(true, element);
                }}
                type="button"
                className="core-btn-secondary"
                disabled={!hasAnyDraftOrSaved}
                onClick={() => clearConfirm.arm(true)}
              >
                Clear keys
              </button>
            )}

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
