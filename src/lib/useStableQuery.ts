import { useEffect, useState, useSyncExternalStore } from "react";
import {
  useConvexConnectionState,
  useQuery,
  type OptionalRestArgsOrSkip,
} from "convex/react";
import type { FunctionReference, FunctionReturnType } from "convex/server";

export interface StableQueryState<T> {
  data: T | undefined;
  isInitialLoading: boolean;
  isRefreshing: boolean;
}

export interface RetainedQuerySnapshot<T> {
  hasValue: boolean;
  value: T | undefined;
}

/** Pure transition helper separating initial loading, stale preservation, skipped queries, and null settled results. */
export function stepRetainedQuerySnapshot<T>(
  prev: RetainedQuerySnapshot<T>,
  raw: T | undefined,
  isSkipped: boolean,
): RetainedQuerySnapshot<T> {
  if (isSkipped) {
    return prev.hasValue ? { hasValue: false, value: undefined } : prev;
  }
  if (raw !== undefined) {
    if (!prev.hasValue || !Object.is(prev.value, raw)) {
      return { hasValue: true, value: raw };
    }
  }
  return prev;
}

/**
 * Derive initial loading and background refreshing flags while keeping previously
 * fetched data visible when reactive Convex arguments change.
 */
export function deriveStableQueryState<T>(
  raw: T | undefined,
  retained: RetainedQuerySnapshot<T>,
  isSkipped: boolean,
): StableQueryState<T> {
  if (isSkipped) {
    return {
      data: undefined,
      isInitialLoading: false,
      isRefreshing: false,
    };
  }
  const resolved =
    raw !== undefined ? raw : retained.hasValue ? retained.value : undefined;
  const isInitialLoading = raw === undefined && !retained.hasValue;
  const isRefreshing = raw === undefined && retained.hasValue;
  return {
    data: resolved,
    isInitialLoading,
    isRefreshing,
  };
}

/**
 * Wrapper around Convex `useQuery` that retains the last defined result while
 * new query arguments resolve, preventing layout collapses and flash-to-skeleton.
 */
export function useStableQuery<Query extends FunctionReference<"query">>(
  query: Query,
  ...args: OptionalRestArgsOrSkip<Query>
): StableQueryState<FunctionReturnType<Query>> {
  const isSkipped = args[0] === "skip";
  const raw = useQuery(query, ...args);
  const [retained, setRetained] = useState<
    RetainedQuerySnapshot<FunctionReturnType<Query>>
  >(() =>
    !isSkipped && raw !== undefined
      ? { hasValue: true, value: raw }
      : { hasValue: false, value: undefined },
  );

  const nextRetained = stepRetainedQuerySnapshot(retained, raw, isSkipped);
  if (nextRetained !== retained) {
    setRetained(nextRetained);
  }

  return deriveStableQueryState(raw, nextRetained, isSkipped);
}

/**
 * Delay showing a busy indicator so fast updates avoid visual flicker while
 * clearing immediately when work finishes.
 */
export function useDelayedFlag(active: boolean, delayMs = 180): boolean {
  const [readyForTrue, setReadyForTrue] = useState(false);

  useEffect(() => {
    if (!active) {
      const clearTimer = window.setTimeout(() => {
        setReadyForTrue(false);
      }, 0);
      return () => window.clearTimeout(clearTimer);
    }

    const timer = window.setTimeout(() => {
      setReadyForTrue(true);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [active, delayMs]);

  return active && readyForTrue;
}

function subscribeOnlineStatus(callback: () => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }
  window.addEventListener("online", callback);
  window.addEventListener("offline", callback);
  return () => {
    window.removeEventListener("online", callback);
    window.removeEventListener("offline", callback);
  };
}

function getNavigatorOnlineSnapshot(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine;
}

export interface ConvexNetworkStatus {
  isOnline: boolean;
  isConnected: boolean;
  hasEverConnected: boolean;
  isReconnecting: boolean;
  isSlowConnection: boolean;
  connectionRetries: number;
}

/** Monitor browser online status and Convex WebSocket connection health. */
export function useConvexNetworkStatus(): ConvexNetworkStatus {
  const connection = useConvexConnectionState();
  const isOnline = useSyncExternalStore(
    subscribeOnlineStatus,
    getNavigatorOnlineSnapshot,
    () => true,
  );
  const [slowPending, setSlowPending] = useState(false);

  useEffect(() => {
    if (connection.isWebSocketConnected || !isOnline) {
      const resetTimer = window.setTimeout(() => {
        setSlowPending(false);
      }, 0);
      return () => window.clearTimeout(resetTimer);
    }

    const slowTimer = window.setTimeout(() => {
      setSlowPending(true);
    }, 4000);
    return () => window.clearTimeout(slowTimer);
  }, [connection.isWebSocketConnected, isOnline]);

  return {
    isOnline,
    isConnected: connection.isWebSocketConnected,
    hasEverConnected: connection.hasEverConnected,
    isReconnecting:
      !isOnline ||
      (!connection.isWebSocketConnected && connection.hasEverConnected),
    isSlowConnection:
      isOnline && !connection.isWebSocketConnected && slowPending,
    connectionRetries: connection.connectionRetries,
  };
}
