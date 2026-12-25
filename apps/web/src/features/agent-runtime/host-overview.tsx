import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ApiError } from "@/api/http";
import {
  fetchHostOverview,
  releaseHost,
  sleepHost,
  slotAvailableFor,
  type HostOverview,
} from "@/api/sandbox-hosts";
import {
  advanceQueuedLaunches,
  getBackgroundLaunchEpoch,
  hasActiveBackgroundLaunches,
  subscribeBackgroundLaunches,
} from "./background-launches";
import { HostOverviewContext, type HostOverviewValue, type HostReleaseEvent } from "./host-overview-context";

/**
 * Provides the shared host overview (see host-overview-context.ts).
 *
 * Polls while the page is visible: fast while a host is starting or running
 * (the states change on their own), slow otherwise, and at once on focus or
 * after any action. A control plane without a broker answers 404: the store
 * then reports `supported=false` and every host surface hides itself.
 */
const FAST_POLL_MS = 3_000;
const SLOW_POLL_MS = 12_000;

interface HostOverviewProviderProps {
  children: ReactNode;
  /** Injected in tests. */
  fetchOverview?: (signal?: AbortSignal) => Promise<HostOverview>;
  sleepImpl?: (productSessionId: string) => Promise<void>;
  releaseImpl?: (productSessionId: string) => Promise<void>;
  /** Disable the timer (tests drive refresh by hand). */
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
  const [lastRelease, setLastRelease] = useState<HostReleaseEvent | null>(null);
  const [stoppingSessionIds, setStoppingSessionIds] = useState<ReadonlySet<string>>(() => new Set());
  const inflight = useRef<Promise<HostOverview | null> | null>(null);
  const queuedRefresh = useRef<Promise<HostOverview | null> | null>(null);
  const supportedRef = useRef(true);
  const launchEpoch = useSyncExternalStore(subscribeBackgroundLaunches, getBackgroundLaunchEpoch);

  const runRefresh = useCallback(async (): Promise<HostOverview | null> => {
    if (!supportedRef.current) return null;
    const startedAt = Date.now();
    let run!: Promise<HostOverview | null>;
    run = (async () => {
      try {
        const next = await fetchOverview();
        setOverview(next);
        setVersion((value) => value + 1);
        advanceQueuedLaunches(next, startedAt, { skipLocalQueueDispatch: next.queue !== undefined });
        return next;
      } catch (error) {
        if (error instanceof ApiError && (error.status === 404 || error.status === 501)) {
          supportedRef.current = false;
          setSupported(false);
        }
        return null;
      } finally {
        if (inflight.current === run) inflight.current = null;
      }
    })();
    inflight.current = run;
    return run;
  }, [fetchOverview]);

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
    (overview?.hosts.some((host) => host.state === "starting" || host.state === "running") ?? false) ||
    ((overview?.queue?.length ?? 0) > 0) ||
    (launchEpoch >= 0 && hasActiveBackgroundLaunches());

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!poll || !supported) return;
    const tick = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void refresh();
    };
    const timer = window.setInterval(tick, lively ? FAST_POLL_MS : SLOW_POLL_MS);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [poll, supported, lively, refresh]);

  const runStoppingAction = useCallback(
    async (id: string, action: (sessionId: string) => Promise<void>) => {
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
    const byId = new Map((overview?.hosts ?? []).map((host) => [host.productSessionId, host]));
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
