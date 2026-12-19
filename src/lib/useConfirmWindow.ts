import { useCallback, useEffect, useRef, useState } from "react";

export interface UseConfirmWindowOptions {
  resetMs?: number;
  getFallbackFocus?: () => HTMLElement | null;
}

function isFocusableElement(
  element: HTMLElement | null,
): element is HTMLElement {
  if (!element || !element.isConnected) return false;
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
  const [pending, setPending] = useState<T | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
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
    const trigger = triggerRef.current;
    triggerRef.current = null;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) return;
    if (isFocusableElement(trigger)) {
      trigger.focus();
      return;
    }
    const fallback = getFallbackFocusRef.current?.() ?? null;
    if (isFocusableElement(fallback)) {
      fallback.focus();
    }
  }, [pending]);

  const arm = useCallback((target: T, trigger?: HTMLElement | null) => {
    triggerRef.current =
      trigger ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    setPending(target);
  }, []);

  const cancel = useCallback(() => {
    setPending(null);
  }, []);

  const isArmed = useCallback((target: T) => pending === target, [pending]);

  return { pending, arm, cancel, isArmed };
}
