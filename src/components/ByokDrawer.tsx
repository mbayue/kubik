import { flushSync } from "react-dom";
import { focusOnFinePointer } from "@/lib/keyboard";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ARCHIL_SANDBOX_REGIONS } from "@kubik-dev/sdk/byok";
import { ShieldCheckIcon, XIcon } from "lucide-react";
import { ProviderFlag } from "@/components/ProviderFlag";
import { Input } from "@/components/ui/input";
import {
  getActiveByokProviders,
  getMissingByokDraftFields,
  isByokDraftDirty,
  type ByokProviderId,
  type SessionByokCredentials,
} from "@/lib/byok";
import { formatProviderName } from "@/lib/routingLabels";
import { useConfirmWindow } from "@/lib/useConfirmWindow";

export interface ByokDrawerProps {
  open: boolean;
  credentials: SessionByokCredentials;
  onSave: (creds: SessionByokCredentials) => void;
  onClear: () => void;
  onClose: () => void;
}

function ProviderHeading({
  providerId,
  active,
}: {
  providerId: ByokProviderId;
  active: boolean;
}) {
  return (
    <h3 className="mb-1 flex items-center gap-2.5 text-[17px] font-semibold">
      <ProviderFlag providerId={providerId} muted={!active} />
      {formatProviderName(providerId)}
      {active && (
        <span className="ml-auto text-[14px] font-semibold text-[var(--status-ok)]">
          Ready
        </span>
      )}
    </h3>
  );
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
  const modalFieldId = useId();
  const vercelFieldId = useId();
  const spritesKeyId = useId();
  const archilKeyId = useId();
  const boatKeyId = useId();
  const smolmachinesKeyId = useId();
  const archilRegionId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstInputRef = useRef<HTMLInputElement | null>(null);
  const discardPromptId = useId();
  const [validationRequested, setValidationRequested] = useState(false);
  const [discardPrompt, setDiscardPrompt] = useState(false);
  const focusBeforePromptRef = useRef<HTMLElement | null>(null);
  const requestCloseRef = useRef<(source: "button" | "escape") => void>(() =>
    onClose(),
  );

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
  const [modalTokenId, setModalTokenId] = useState(
    credentials.modalTokenId ?? "",
  );
  const [modalTokenSecret, setModalTokenSecret] = useState(
    credentials.modalTokenSecret ?? "",
  );
  const [modalEnvironment, setModalEnvironment] = useState(
    credentials.modalEnvironment ?? "",
  );
  const [vercelToken, setVercelToken] = useState(credentials.vercelToken ?? "");
  const [vercelTeamId, setVercelTeamId] = useState(
    credentials.vercelTeamId ?? "",
  );
  const [vercelProjectId, setVercelProjectId] = useState(
    credentials.vercelProjectId ?? "",
  );
  const [spritesToken, setSpritesToken] = useState(
    credentials.spritesToken ?? "",
  );
  const [archilApiKey, setArchilApiKey] = useState(
    credentials.archilApiKey ?? "",
  );
  const [boatApiKey, setBoatApiKey] = useState(credentials.boatApiKey ?? "");
  const [smolmachinesApiKey, setSmolmachinesApiKey] = useState(
    credentials.smolmachinesApiKey ?? "",
  );
  const [archilRegion, setArchilRegion] = useState(
    credentials.archilRegion ?? "",
  );
  const clearConfirm = useConfirmWindow<"clear">({
    resetMs: 5000,
    getFallbackFocus: () => firstInputRef.current,
  });

  useEffect(() => {
    const previousActive =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const isFinePointer =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(pointer: fine)").matches;
    (isFinePointer ? firstInputRef.current : dialogRef.current)?.focus();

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
        requestCloseRef.current("escape");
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
    modalTokenId: modalTokenId.trim() || undefined,
    modalTokenSecret: modalTokenSecret.trim() || undefined,
    modalEnvironment: modalEnvironment.trim() || undefined,
    vercelToken: vercelToken.trim() || undefined,
    vercelTeamId: vercelTeamId.trim() || undefined,
    vercelProjectId: vercelProjectId.trim() || undefined,
    spritesToken: spritesToken.trim() || undefined,
    archilApiKey: archilApiKey.trim() || undefined,
    archilRegion: archilRegion.trim() || undefined,
    boatApiKey: boatApiKey.trim() || undefined,
    smolmachinesApiKey: smolmachinesApiKey.trim() || undefined,
  };
  const draftActive = getActiveByokProviders(draftCreds);
  const draftDirty = isByokDraftDirty(draftCreds, credentials);

  useEffect(() => {
    if (!draftDirty) return;
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [draftDirty]);
  const hasAnyDraftOrSaved =
    Object.values(draftCreds).some(Boolean) ||
    Object.values(credentials).some((val) => Boolean(val?.trim()));
  const missingFields = getMissingByokDraftFields(draftCreds);
  const partialBlaxel = Boolean(missingFields.blaxel);
  const partialModal = Boolean(missingFields.modal);
  const partialVercel = Boolean(missingFields.vercel);
  const partialArchil = Boolean(missingFields.archil);

  function validationProps(
    providerId: ByokProviderId,
    field: keyof SessionByokCredentials,
    descriptionId: string,
  ) {
    const invalid =
      validationRequested && missingFields[providerId]?.includes(field);
    return {
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? descriptionId : undefined,
    };
  }

  function updateField(setter: (value: string) => void, value: string) {
    setter(value);
    if (clearConfirm.pending !== null) {
      clearConfirm.cancel();
    }
    if (discardPrompt) {
      setDiscardPrompt(false);
    }
  }

  /**
   * Close right away when nothing changed; otherwise ask before discarding
   * typed keys. Pressing Close (or the backdrop) again while the prompt is
   * open discards; Escape keeps editing.
   */
  function requestClose(source: "button" | "escape") {
    if (discardPrompt) {
      if (source === "escape") {
        keepEditing();
      } else {
        onClose();
      }
      return;
    }
    if (!isByokDraftDirty(draftCreds, credentials)) {
      onClose();
      return;
    }
    focusBeforePromptRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setDiscardPrompt(true);
  }

  function keepEditing() {
    setDiscardPrompt(false);
    const previous = focusBeforePromptRef.current;
    focusBeforePromptRef.current = null;
    if (previous && previous.isConnected) {
      previous.focus();
    } else {
      firstInputRef.current?.focus();
    }
  }

  // The Escape listener is registered once, so it reads the latest handler.
  useEffect(() => {
    requestCloseRef.current = requestClose;
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (Object.keys(missingFields).length > 0) {
      const form = event.currentTarget;
      flushSync(() => setValidationRequested(true));
      form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      return;
    }
    onSave(draftCreds);
  }

  function handleClear() {
    setValidationRequested(false);
    setDaytonaApiKey("");
    setBlaxelApiKey("");
    setBlaxelWorkspace("");
    setInstaboxApiKey("");
    setBoxdApiKey("");
    setBoxdRegion("");
    setLuxorApiKey("");
    setModalTokenId("");
    setModalTokenSecret("");
    setModalEnvironment("");
    setVercelToken("");
    setVercelTeamId("");
    setVercelProjectId("");
    setSpritesToken("");
    setArchilApiKey("");
    setArchilRegion("");
    setBoatApiKey("");
    setSmolmachinesApiKey("");
    clearConfirm.cancel();
    onClear();
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end overscroll-contain">
      <div
        aria-hidden="true"
        onClick={() => requestClose("button")}
        className="fixed inset-0 overscroll-contain bg-[color-mix(in_srgb,var(--sea)_55%,transparent)] dark:bg-black/65"
      />

      <div
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
        aria-modal="true"
        aria-labelledby="byok-drawer-title"
        className="relative z-10 flex h-full w-full max-w-md flex-col border-l border-[var(--core-line)] bg-[var(--core-paper)] text-[var(--core-fg)] shadow-xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--ring)]"
      >
        <div className="flex items-center justify-between gap-3 border-b border-[var(--core-line)] px-5 py-4">
          <div>
            <h2
              id="byok-drawer-title"
              className="font-display text-[30px] leading-tight tracking-[-0.02em] text-balance text-[var(--core-fg)]"
            >
              Provider keys (BYOK)
            </h2>
          </div>

          <button
            type="button"
            className="core-btn-secondary"
            data-size="sm"
            aria-label="Close Provider keys (BYOK) drawer"
            onClick={() => requestClose("button")}
          >
            <XIcon className="h-4 w-4" aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>

        {discardPrompt && (
          <div
            role="group"
            aria-labelledby={discardPromptId}
            className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--core-line)] bg-[var(--core-paper)] px-5 py-3"
          >
            <p
              id={discardPromptId}
              className="text-[15px] font-semibold text-[var(--core-fg)]"
            >
              Discard unsaved keys?
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                ref={focusOnFinePointer}
                className="core-chip-btn min-h-11 sm:min-h-10"
                onClick={keepEditing}
              >
                Keep editing
              </button>
              <button
                type="button"
                className="core-btn-secondary"
                data-size="sm"
                data-tone="danger"
                onClick={onClose}
              >
                Discard
              </button>
            </div>
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="flex flex-1 flex-col justify-between overflow-y-auto overscroll-contain p-5"
        >
          <div className="flex flex-col gap-5">
            <div className="flex items-start gap-2.5 rounded-[4px] bg-[var(--core-paper)] p-4 text-[14px] leading-snug text-[var(--core-fg)]">
              <ShieldCheckIcon
                className="mt-0.5 h-4 w-4 shrink-0 text-[var(--core-accent)]"
                aria-hidden="true"
              />
              <span>
                Keys stay in this tab&apos;s sessionStorage and are sent with
                each request. Kubik never saves them in its database or Run
                logs.
              </span>
            </div>

            <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
              <div className="flex flex-col gap-1.5">
                <ProviderHeading
                  providerId="daytona"
                  active={draftActive.includes("daytona")}
                />
                <label
                  htmlFor={daytonaId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>Daytona API key</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    DAYTONA_API_KEY
                  </span>
                </label>
                <Input
                  ref={firstInputRef}
                  id={daytonaId}
                  name="daytonaApiKey"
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
                  <ProviderHeading
                    providerId="blaxel"
                    active={draftActive.includes("blaxel")}
                  />
                  <label
                    htmlFor={blaxelKeyId}
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Blaxel API key</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      BL_API_KEY
                    </span>
                  </label>
                  <Input
                    id={blaxelKeyId}
                    name="blaxelApiKey"
                    {...validationProps(
                      "blaxel",
                      "blaxelApiKey",
                      blaxelKeyId + "-error",
                    )}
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
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Blaxel workspace</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      BL_WORKSPACE
                    </span>
                  </label>
                  <Input
                    id={blaxelWorkspaceId}
                    name="blaxelWorkspace"
                    {...validationProps(
                      "blaxel",
                      "blaxelWorkspace",
                      blaxelKeyId + "-error",
                    )}
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={blaxelWorkspace}
                    onChange={(event) => {
                      updateField(setBlaxelWorkspace, event.target.value);
                    }}
                    placeholder="my-workspace…"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>
              </div>

              {/* Stays mounted so the hint is announced when it appears. */}
              <p
                role="status"
                id={blaxelKeyId + "-error"}
                className={partialBlaxel ? "text-[13px]" : "sr-only"}
                style={{ color: "var(--status-warn)" }}
              >
                {partialBlaxel
                  ? "Enter both BL_API_KEY and BL_WORKSPACE to unlock Blaxel BYOK runs."
                  : ""}
              </p>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="instabox"
                  active={draftActive.includes("instabox")}
                />
                <label
                  htmlFor={instaboxKeyId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>InstaBox API key</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    INSTABOX_API_KEY
                  </span>
                </label>
                <Input
                  id={instaboxKeyId}
                  name="instaboxApiKey"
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
                  <ProviderHeading
                    providerId="boxd"
                    active={draftActive.includes("boxd")}
                  />
                  <label
                    htmlFor={boxdKeyId}
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Boxd API key</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      BOXD_API_KEY
                    </span>
                  </label>
                  <Input
                    id={boxdKeyId}
                    name="boxdApiKey"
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
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Boxd region (optional)</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      BOXD_REGION
                    </span>
                  </label>
                  <Input
                    id={boxdRegionId}
                    name="boxdRegion"
                    type="text"
                    autoComplete="off"
                    spellCheck={false}
                    value={boxdRegion}
                    onChange={(event) => {
                      updateField(setBoxdRegion, event.target.value);
                    }}
                    placeholder="fra or nyc…"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>
              </div>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="luxor"
                  active={draftActive.includes("luxor")}
                />
                <label
                  htmlFor={luxorKeyId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>Luxor API key</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    LUXOR_API_KEY
                  </span>
                </label>
                <Input
                  id={luxorKeyId}
                  name="luxorApiKey"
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

              <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="modal"
                  active={draftActive.includes("modal")}
                />
                {[
                  {
                    name: "modalTokenId" as const,
                    label: "Modal token ID",
                    env: "MODAL_TOKEN_ID",
                    type: "password",
                    placeholder: "ak-…",
                    value: modalTokenId,
                    setValue: setModalTokenId,
                  },
                  {
                    name: "modalTokenSecret" as const,
                    label: "Modal token secret",
                    env: "MODAL_TOKEN_SECRET",
                    type: "password",
                    placeholder: "as-…",
                    value: modalTokenSecret,
                    setValue: setModalTokenSecret,
                  },
                  {
                    name: "modalEnvironment" as const,
                    label: "Modal environment (optional)",
                    env: "MODAL_ENVIRONMENT",
                    type: "text",
                    placeholder: "Workspace default…",
                    value: modalEnvironment,
                    setValue: setModalEnvironment,
                  },
                ].map(
                  ({
                    name,
                    label,
                    env,
                    type,
                    placeholder,
                    value,
                    setValue,
                  }) => {
                    const id = `${modalFieldId}-${name}`;
                    return (
                      <div key={name} className="flex flex-col gap-1.5">
                        <label
                          htmlFor={id}
                          className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                        >
                          <span>{label}</span>
                          <span
                            translate="no"
                            className="font-mono text-[13px] text-[var(--core-mute)]"
                          >
                            {env}
                          </span>
                        </label>
                        <Input
                          id={id}
                          name={name}
                          {...validationProps(
                            "modal",
                            name,
                            modalFieldId + "-error",
                          )}
                          type={type}
                          autoComplete="off"
                          spellCheck={false}
                          value={value}
                          onChange={(event) =>
                            updateField(setValue, event.target.value)
                          }
                          placeholder={placeholder}
                          className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                        />
                      </div>
                    );
                  },
                )}
                <p
                  role="status"
                  id={modalFieldId + "-error"}
                  className={partialModal ? "text-[13px]" : "sr-only"}
                  style={{ color: "var(--status-warn)" }}
                >
                  {partialModal
                    ? "Enter both MODAL_TOKEN_ID and MODAL_TOKEN_SECRET to use Modal BYOK."
                    : ""}
                </p>
              </div>

              <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="vercel"
                  active={draftActive.includes("vercel")}
                />
                {[
                  {
                    name: "vercelToken" as const,
                    label: "Vercel token",
                    env: "VERCEL_TOKEN",
                    type: "password",
                    placeholder: "vcp_…",
                    value: vercelToken,
                    setValue: setVercelToken,
                  },
                  {
                    name: "vercelTeamId" as const,
                    label: "Vercel team ID",
                    env: "VERCEL_TEAM_ID",
                    type: "text",
                    placeholder: "team_…",
                    value: vercelTeamId,
                    setValue: setVercelTeamId,
                  },
                  {
                    name: "vercelProjectId" as const,
                    label: "Vercel project ID",
                    env: "VERCEL_PROJECT_ID",
                    type: "text",
                    placeholder: "prj_…",
                    value: vercelProjectId,
                    setValue: setVercelProjectId,
                  },
                ].map(
                  ({
                    name,
                    label,
                    env,
                    type,
                    placeholder,
                    value,
                    setValue,
                  }) => {
                    const id = `${vercelFieldId}-${name}`;
                    return (
                      <div key={name} className="flex flex-col gap-1.5">
                        <label
                          htmlFor={id}
                          className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                        >
                          <span>{label}</span>
                          <span
                            translate="no"
                            className="font-mono text-[13px] text-[var(--core-mute)]"
                          >
                            {env}
                          </span>
                        </label>
                        <Input
                          id={id}
                          name={name}
                          {...validationProps(
                            "vercel",
                            name,
                            vercelFieldId + "-error",
                          )}
                          type={type}
                          autoComplete="off"
                          spellCheck={false}
                          value={value}
                          onChange={(event) =>
                            updateField(setValue, event.target.value)
                          }
                          placeholder={placeholder}
                          className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                        />
                      </div>
                    );
                  },
                )}
                <p
                  role="status"
                  id={vercelFieldId + "-error"}
                  className={partialVercel ? "text-[13px]" : "sr-only"}
                  style={{ color: "var(--status-warn)" }}
                >
                  {partialVercel
                    ? "Enter VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID together to use Vercel BYOK."
                    : ""}
                </p>
              </div>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="sprites"
                  active={draftActive.includes("sprites")}
                />
                <label
                  htmlFor={spritesKeyId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>Fly.io Sprites token</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    SPRITES_TOKEN
                  </span>
                </label>
                <Input
                  id={spritesKeyId}
                  name="spritesToken"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={spritesToken}
                  onChange={(event) => {
                    updateField(setSpritesToken, event.target.value);
                  }}
                  placeholder="Sprites API token…"
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="boat"
                  active={draftActive.includes("boat")}
                />
                <label
                  htmlFor={boatKeyId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>boat.dev API key</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    BOAT_API_KEY
                  </span>
                </label>
                <Input
                  id={boatKeyId}
                  name="boatApiKey"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={boatApiKey}
                  onChange={(event) =>
                    updateField(setBoatApiKey, event.target.value)
                  }
                  placeholder="boat_…"
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-1.5 border-t border-[var(--core-line)] pt-4">
                <ProviderHeading
                  providerId="smolmachines"
                  active={draftActive.includes("smolmachines")}
                />
                <label
                  htmlFor={smolmachinesKeyId}
                  className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                >
                  <span>Smol Machines API key</span>
                  <span
                    translate="no"
                    className="font-mono text-[13px] text-[var(--core-mute)]"
                  >
                    SMOL_CLOUD_TOKEN
                  </span>
                </label>
                <Input
                  id={smolmachinesKeyId}
                  name="smolmachinesApiKey"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={smolmachinesApiKey}
                  onChange={(event) =>
                    updateField(setSmolmachinesApiKey, event.target.value)
                  }
                  placeholder="smk_…"
                  className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                />
              </div>

              <div className="flex flex-col gap-4 border-t border-[var(--core-line)] pt-4">
                <div className="flex flex-col gap-1.5">
                  <ProviderHeading
                    providerId="archil"
                    active={draftActive.includes("archil")}
                  />
                  <label
                    htmlFor={archilKeyId}
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Archil API key</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      ARCHIL_API_KEY
                    </span>
                  </label>
                  <Input
                    id={archilKeyId}
                    name="archilApiKey"
                    {...validationProps(
                      "archil",
                      "archilApiKey",
                      archilKeyId + "-error",
                    )}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={archilApiKey}
                    onChange={(event) => {
                      updateField(setArchilApiKey, event.target.value);
                    }}
                    placeholder="key-…"
                    className="min-h-11 bg-[var(--core-paper)] font-mono text-sm"
                  />
                </div>

                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor={archilRegionId}
                    className="flex items-center justify-between text-[15px] font-semibold text-[var(--core-fg)]"
                  >
                    <span>Archil region</span>
                    <span
                      translate="no"
                      className="font-mono text-[13px] text-[var(--core-mute)]"
                    >
                      ARCHIL_REGION
                    </span>
                  </label>
                  <select
                    id={archilRegionId}
                    name="archilRegion"
                    {...validationProps(
                      "archil",
                      "archilRegion",
                      archilKeyId + "-error",
                    )}
                    value={archilRegion}
                    onChange={(event) => {
                      updateField(setArchilRegion, event.target.value);
                    }}
                    className="min-h-11 w-full rounded-[4px] border-[1.5px] border-[var(--core-line-strong)] bg-[var(--core-paper)] px-2.5 font-mono text-sm text-[var(--core-fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] aria-invalid:border-[var(--status-err)] aria-invalid:ring-[var(--status-err)]/20"
                  >
                    <option value="">Select a region</option>
                    {ARCHIL_SANDBOX_REGIONS.map((region) => (
                      <option key={region} value={region}>
                        {region}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Stays mounted so the hint is announced when it appears. */}
                <p
                  role="status"
                  id={archilKeyId + "-error"}
                  className={partialArchil ? "text-[13px]" : "sr-only"}
                  style={{ color: "var(--status-warn)" }}
                >
                  {partialArchil
                    ? "Enter both ARCHIL_API_KEY and ARCHIL_REGION to use Archil BYOK."
                    : ""}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-2.5 border-t border-[var(--core-line)] pt-4 pb-[env(safe-area-inset-bottom)]">
            {clearConfirm.isArmed("clear") ? (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  ref={focusOnFinePointer}
                  className="core-chip-btn min-h-11 sm:min-h-10"
                  onClick={() => clearConfirm.cancel()}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="core-btn-secondary"
                  data-size="sm"
                  data-tone="danger"
                  onClick={handleClear}
                >
                  Clear all keys
                </button>
              </div>
            ) : (
              <button
                ref={(element) => {
                  clearConfirm.registerTrigger("clear", element);
                }}
                type="button"
                className="core-btn-secondary"
                disabled={!hasAnyDraftOrSaved}
                onClick={() => clearConfirm.arm("clear")}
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
