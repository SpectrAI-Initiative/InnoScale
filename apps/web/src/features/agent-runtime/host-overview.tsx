import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ApiError } from "@/api/http";
import {
  fetchHostOverview,
  parseHostOverview,
  releaseHost,
  sleepHost,
  slotAvailableFor,
  type HostOverview,
} from "@/api/sandbox-hosts";
import {
  advanceQueuedLaunches,
  cancelBackgroundPromptDispatch,
  getBackgroundLaunchEpoch,
  hasActiveBackgroundLaunches,
  subscribeBackgroundLaunches,
} from "./background-launches";
import { HostOverviewContext, type HostOverviewValue, type HostReleaseEvent } from "./host-overview-context";

/**
 * Provides the shared host overview (see host-overview-context.ts).
 *
 * Subscribes to a single per-user SSE stream (`GET /api/sandbox/events`) so
 * host state changes and cross-tab releases arrive within ~50–200ms without
 * high-frequency polling. Falls back to low-frequency reconciliation polling
 * (3s while active, 30s idle with SSE, 12s idle without SSE). A control plane without
 * a broker answers 404: the store then reports `supported=false` and hides
 * every host surface.
 */
const FAST_POLL_MS = 3_000;
const SLOW_POLL_MS = 12_000;
const SSE_RECONCILE_POLL_MS = 30_000;
const SSE_EVENTS_URL = "/api/sandbox/events";

interface HostOverviewProviderProps {
  children: ReactNode;
  /** Injected in tests. */
  fetchOverview?: (signal?: AbortSignal) => Promise<HostOverview>;
  sleepImpl?: (productSessionId: string) => Promise<void>;
  releaseImpl?: (productSessionId: string) => Promise<void>;
  /** Disable the timer and SSE stream (tests drive refresh by hand). */
  poll?: boolean;
}

export function HostOverviewProvider({
  children,
  fetchOverview = fetchHostOverview,
  sleepImpl = sleepHost,
  releaseImpl = releaseHost,
  poll = true,
}: HostOverviewProviderProps) {
  const [overview, setOverview] = useState<HostOverview | null>(null);
  const [version, setVersion] = useState(0);
  const [supported, setSupported] = useState(true);
  const [subscriptionAttempt, setSubscriptionAttempt] = useState(0);
  const [sseConnected, setSseConnected] = useState(false);
  const [lastRelease, setLastRelease] = useState<HostReleaseEvent | null>(null);
  const [stoppingSessionIds, setStoppingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const inflight = useRef<Promise<HostOverview | null> | null>(null);
  const queuedRefresh = useRef<Promise<HostOverview | null> | null>(null);
  const supportedRef = useRef(true);
  const sseConnectedRef = useRef(false);
  const streamRevision = useRef(0);
  const latestServerVersionRef = useRef<number | null>(null);
  const prevActiveIdsRef = useRef<Set<string>>(new Set());
  const launchEpoch = useSyncExternalStore(subscribeBackgroundLaunches, getBackgroundLaunchEpoch);
  // A background prompt can outlive its provider. Ignore both its delayed
  // refresh callbacks and any response still in flight on unmount: applying
  // that old capacity snapshot would dispatch the new provider's global queue.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const applyOverview = useCallback((next: HostOverview, fetchedAt: number, fromSse = false): boolean => {
    if (typeof next.version === "number") {
      if (latestServerVersionRef.current !== null && next.version < latestServerVersionRef.current) {
        return false;
      }
      latestServerVersionRef.current = next.version;
    }

    if (fromSse) streamRevision.current += 1;
    const nextActiveIds = new Set(
      next.hosts.filter((host) => host.holdsSlot).map((host) => host.productSessionId),
    );
    if (fromSse && prevActiveIdsRef.current.size > 0) {
      for (const prevId of prevActiveIdsRef.current) {
        if (!nextActiveIds.has(prevId)) {
          cancelBackgroundPromptDispatch(prevId);
          setLastRelease((prev) => ({ sessionId: prevId, seq: (prev?.seq ?? 0) + 1 }));
        }
      }
    }
    prevActiveIdsRef.current = nextActiveIds;

    setOverview(next);
    setVersion((value) => value + 1);
    advanceQueuedLaunches(next, fetchedAt, { skipLocalQueueDispatch: next.queue !== undefined });
    return true;
  }, []);

  const runRefresh = useCallback(async (): Promise<HostOverview | null> => {
    if (!mounted.current || !supportedRef.current) return null;
    const startedAt = Date.now();
    const revision = streamRevision.current;
    const run: Promise<HostOverview | null> = (async () => {
      try {
        const next = await fetchOverview();
        if (!mounted.current) return null;
        // An older GET must not undo a push, even with the same version
        // (or after the process-local event counter resets on reconnect).
        if (revision !== streamRevision.current) return null;
        if (!applyOverview(next, startedAt, false)) return null;
        return next;
      } catch (error) {
        if (!mounted.current || revision !== streamRevision.current) return null;
        if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
          supportedRef.current = false;
          setSupported(false);
        }
        return null;
      }
    })().finally(() => {
      if (inflight.current === run) inflight.current = null;
    });
    inflight.current = run;
    return run;
  }, [fetchOverview, applyOverview]);

  const refresh = useCallback(async (): Promise<HostOverview | null> => {
    if (!supportedRef.current) return null;
    if (!inflight.current) return runRefresh();
    if (!queuedRefresh.current) {
      queuedRefresh.current = inflight.current.then(() => {
        queuedRefresh.current = null;
        return runRefresh();
      });
    }
    return queuedRefresh.current;
  }, [runRefresh]);

  const lively =
    (overview?.hosts.some(
      (host) => host.state === "starting" || host.state === "running" || host.state === "pausing" || host.state === "releasing",
    ) ?? false) ||
    ((overview?.queue?.length ?? 0) > 0) ||
    (launchEpoch >= 0 && hasActiveBackgroundLaunches());

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!poll || !supported || typeof EventSource === "undefined") {
      sseConnectedRef.current = false;
      setSseConnected(false);
      return;
    }
    let closed = false;
    let retryTimer: number | undefined;
    const source = new EventSource(SSE_EVENTS_URL, { withCredentials: true });

    const markConnected = () => {
      if (closed) return;
      if (!sseConnectedRef.current) {
        sseConnectedRef.current = true;
        setSseConnected(true);
      }
    };

    source.onopen = () => {
      if (closed) return;
      streamRevision.current += 1;
      latestServerVersionRef.current = null;
      markConnected();
    };

    const onOverviewEvent = (event: MessageEvent) => {
      if (closed) return;
      markConnected();
      try {
        const parsed = parseHostOverview(JSON.parse(String(event.data)));
        applyOverview(parsed, Date.now(), true);
      } catch {
        // Malformed SSE frame: ignore and let next frame or reconcile recover.
      }
    };

    source.addEventListener("overview", onOverviewEvent as EventListener);
    source.onerror = () => {
      if (closed) return;
      // The new process can restart its counter at zero before SSE reopens.
      // Discard reads started before the disconnect, including late 404s.
      streamRevision.current += 1;
      latestServerVersionRef.current = null;
      if (sseConnectedRef.current) {
        sseConnectedRef.current = false;
        setSseConnected(false);
      }
      // CONNECTING is retried by the browser. A terminal failure needs a
      // fresh subscription, at most once per slow polling interval.
      if (source.readyState === EventSource.CLOSED && retryTimer === undefined) {
        retryTimer = window.setTimeout(() => setSubscriptionAttempt(attempt => attempt + 1), SLOW_POLL_MS);
      }
      // Verify broker support on disconnect so 404/501 closes EventSource cleanly.
      void refresh();
    };

    return () => {
      closed = true;
      window.clearTimeout(retryTimer);
      sseConnectedRef.current = false;
      setSseConnected(false);
      source.removeEventListener("overview", onOverviewEvent as EventListener);
      source.close();
    };
  }, [poll, supported, applyOverview, refresh, subscriptionAttempt]);

  useEffect(() => {
    if (!poll || !supported) return;
    const tick = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void refresh();
    };
    const onFocusOrVisible = () => {
      tick();
    };
    const intervalMs = lively ? FAST_POLL_MS : sseConnected ? SSE_RECONCILE_POLL_MS : SLOW_POLL_MS;
    const timer = window.setInterval(tick, intervalMs);
    window.addEventListener("focus", onFocusOrVisible);
    document.addEventListener("visibilitychange", onFocusOrVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocusOrVisible);
      document.removeEventListener("visibilitychange", onFocusOrVisible);
    };
  }, [poll, supported, sseConnected, lively, refresh]);

  const runStoppingAction = useCallback(
    async (id: string, action: (sessionId: string) => Promise<void>) => {
      cancelBackgroundPromptDispatch(id);
      setStoppingSessionIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      try {
        await action(id);
        setLastRelease((prev) => ({ sessionId: id, seq: (prev?.seq ?? 0) + 1 }));
      } finally {
        try {
          await refresh();
        } finally {
          setStoppingSessionIds((prev) => {
            if (!prev.has(id)) return prev;
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }
      }
    },
    [refresh],
  );

  const value = useMemo<HostOverviewValue>(() => {
    // Prefer an active lease to a stale sleeping record for the same session.
    const byId = new Map<string, HostOverview["hosts"][number]>();
    for (const host of overview?.hosts ?? []) {
      const previous = byId.get(host.productSessionId);
      if (!previous || (!previous.holdsSlot && host.holdsSlot)) byId.set(host.productSessionId, host);
    }
    const queueById = new Map((overview?.queue ?? []).map((item) => [item.productSessionId, item]));
    return {
      supported,
      overview,
      version,
      lastRelease,
      stoppingSessionIds,
      hostOf: (id) => byId.get(id) ?? null,
      stateOf: (id) => byId.get(id)?.state ?? "none",
      slotAvailableFor: (id) => (overview ? slotAvailableFor(overview, id) : true),
      queueOf: (id) => queueById.get(id) ?? null,
      hasQueued: (overview?.queue?.length ?? 0) > 0,
      refresh,
      sleep: (id) => runStoppingAction(id, sleepImpl),
      release: (id) => runStoppingAction(id, releaseImpl),
    };
  }, [overview, version, supported, lastRelease, stoppingSessionIds, refresh, runStoppingAction, sleepImpl, releaseImpl]);

  return <HostOverviewContext.Provider value={value}>{children}</HostOverviewContext.Provider>;
}
