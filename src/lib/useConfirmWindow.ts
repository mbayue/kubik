import { useCallback, useEffect, useState } from "react";

/** Manage a timed two-click confirmation window that auto-resets after resetMs. */
export function useConfirmWindow<T>(resetMs = 5000) {
  const [pending, setPending] = useState<T | null>(null);

  useEffect(() => {
    if (pending === null) return;
    const timer = window.setTimeout(() => {
      setPending(null);
    }, resetMs);
    return () => window.clearTimeout(timer);
  }, [pending, resetMs]);

  const arm = useCallback((target: T) => {
    setPending(target);
  }, []);

  const cancel = useCallback(() => {
    setPending(null);
  }, []);

  const isArmed = useCallback((target: T) => pending === target, [pending]);

  return { pending, arm, cancel, isArmed };
}
