import { useCallback, useEffect, useRef, useState } from "react";

export interface UseConfirmWindowOptions {
  resetMs?: number;
  getFallbackFocus?: () => HTMLElement | null;
  /**
   * Restore focus when the window closes (default true). Turn it off for a
   * single button that only changes its label, which keeps focus itself.
   */
  restoreFocus?: boolean;
}

function isFocusableElement(
  element: HTMLElement | null,
): element is HTMLElement {
  if (
    !element ||
    element === document.body ||
    !element.isConnected ||
    element.tabIndex < 0
  ) {
    return false;
  }
  if (element.getAttribute("aria-disabled") === "true") return false;
  return !(
    "disabled" in element && Boolean((element as HTMLButtonElement).disabled)
  );
}

/**
 * Manage a timed two-click confirmation window that auto-resets after resetMs
 * and restores keyboard focus when the confirmation closes.
 */
export function useConfirmWindow<T>(options: UseConfirmWindowOptions = {}) {
  const resetMs = options.resetMs ?? 5000;
  const restoreFocus = options.restoreFocus ?? true;
  const [pending, setPending] = useState<T | null>(null);
  const triggersRef = useRef(new Map<T, HTMLElement>());
  const lastTargetRef = useRef<T | null>(null);
  const activeAtArmRef = useRef<HTMLElement | null>(null);
  const wasPendingRef = useRef(false);
  const getFallbackFocusRef = useRef(options.getFallbackFocus);

  useEffect(() => {
    getFallbackFocusRef.current = options.getFallbackFocus;
  }, [options.getFallbackFocus]);

  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => {
      setPending(null);
    }, resetMs);
    return () => window.clearTimeout(timer);
  }, [pending, resetMs]);

  useEffect(() => {
    if (pending !== null) {
      wasPendingRef.current = true;
      return;
    }
    if (!wasPendingRef.current) return;
    wasPendingRef.current = false;
    const target = lastTargetRef.current;
    lastTargetRef.current = null;
    const activeAtArm = activeAtArmRef.current;
    activeAtArmRef.current = null;
    if (!restoreFocus) return;
    const trigger =
      target !== null ? (triggersRef.current.get(target) ?? null) : null;
    const active = document.activeElement;
    const focusLost =
      !(active instanceof HTMLElement) ||
      active === document.body ||
      active === trigger ||
      !isFocusableElement(active);
    if (!focusLost) return;
    if (isFocusableElement(trigger)) {
      trigger.focus();
      return;
    }
    if (isFocusableElement(activeAtArm) && activeAtArm !== trigger) {
      activeAtArm.focus();
      return;
    }
    const fallback = getFallbackFocusRef.current?.() ?? null;
    if (isFocusableElement(fallback)) {
      fallback.focus();
    }
  }, [pending, restoreFocus]);

  const registerTrigger = useCallback(
    (target: T, element: HTMLElement | null) => {
      if (element) {
        triggersRef.current.set(target, element);
      } else {
        triggersRef.current.delete(target);
      }
    },
    [],
  );

  const arm = useCallback((target: T) => {
    lastTargetRef.current = target;
    activeAtArmRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setPending(target);
  }, []);

  const cancel = useCallback(() => {
    setPending(null);
  }, []);

  const isArmed = useCallback((target: T) => pending === target, [pending]);

  return { pending, arm, cancel, isArmed, registerTrigger };
}
