import { useEffect, useRef, useState } from "react";
import type { IdLookup } from "./urlState";

/**
 * Look up `id` once with `fetchDetail` (a one-shot detail query) while
 * `needed` is true, for a selected id that is not in the recent feed. A null
 * result or an error (unknown, hidden or malformed id) counts as "missing".
 */
export function useIdLookup(
  id: string | null,
  needed: boolean,
  fetchDetail: (id: string) => Promise<unknown>,
): IdLookup {
  const [result, setResult] = useState<{
    id: string;
    found: boolean;
  } | null>(null);
  const fetchDetailRef = useRef(fetchDetail);

  useEffect(() => {
    fetchDetailRef.current = fetchDetail;
  }, [fetchDetail]);

  const resolvedForId = result !== null && result.id === id;

  useEffect(() => {
    if (!needed || id === null || resolvedForId) return;
    let cancelled = false;
    fetchDetailRef.current(id).then(
      (detail) => {
        if (!cancelled) {
          setResult({ id, found: detail !== null && detail !== undefined });
        }
      },
      () => {
        if (!cancelled) setResult({ id, found: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [id, needed, resolvedForId]);

  if (!needed || id === null) return "idle";
  if (!resolvedForId) return "checking";
  return result.found ? "found" : "missing";
}
