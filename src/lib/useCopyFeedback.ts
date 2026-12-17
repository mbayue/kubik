import { useEffect, useRef, useState } from "react";

export interface UseCopyFeedbackOptions {
  resetMs?: number;
  errorMessage?: string;
}

export interface CopyFeedbackState<T extends string = string> {
  copiedKey: T | null;
  copyError: string | null;
  copy: (key: T, value: string) => Promise<void>;
  clearCopyError: () => void;
}

/** Manage transient clipboard copy feedback with unmount-safe timer cleanup. */
export function useCopyFeedback<T extends string = string>(
  options?: UseCopyFeedbackOptions,
): CopyFeedbackState<T> {
  const resetMs = options?.resetMs ?? 2000;
  const errorMessage =
    options?.errorMessage ??
    "Clipboard access unavailable. Copy the text manually.";

  const [copiedKey, setCopiedKey] = useState<T | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  async function copy(key: T, value: string): Promise<void> {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedKey(null);
        copyTimerRef.current = null;
      }, resetMs);
    } catch {
      setCopyError(errorMessage);
    }
  }

  function clearCopyError(): void {
    setCopyError(null);
  }

  return { copiedKey, copyError, copy, clearCopyError };
}
