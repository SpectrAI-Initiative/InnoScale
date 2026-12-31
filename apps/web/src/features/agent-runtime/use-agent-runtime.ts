import { useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import {
  awaitRuntimeSettled,
  classifyRuntimeError,
  isRuntimeRefusal,
  runtimePath,
  toRuntimeError,
  type AgentQuotaInfo,
  type AgentRuntimeApi,
} from "@/api/opencode-runtime";
import {
  cancelSandboxQueue,
  enqueueSandboxQueue,
  queueReasonFor,
  updateSandboxQueuePrompt,
  type HostOverview,
  type QueuedHostView,
} from "@/api/sandbox-hosts";
import type { GatewaySignal } from "./gateway-watch";
import { useHostOverview } from "./host-overview-context";
import {
  clearBackgroundLaunch,
  clearRejectedBackgroundLaunch,
  enqueueBehindExistingQueue,
  getBackgroundLaunch,
  getBackgroundLaunchEpoch,
  getQueuePosition,
  hasPendingServerEnqueue,
  pendingServerEnqueue,
  restoreCancelledPrompt,
  registerQueuedBackgroundLaunch,
  setBackgroundLaunchWaitPaused,
  startBackgroundLaunch,
  subscribeBackgroundLaunches,
  subscribeSessionLaunch,
  takeFailedPrompt,
  updateBackgroundLaunchPrompt,
  type ColdPromptAttachment,
} from "./background-launches";
import type { OpenCodeAppLoader } from "./opencode/load-opencode-app";
import { OpenCodeAppError } from "./opencode/manifest";
import {
  agentRuntimeReducer,
  initialAgentRuntimeState,
  isRuntimeBusy,
  isRuntimeMounted,
  isOpenCodePinMismatch,
  type AgentRuntimeState,
} from "./runtime-reducer";

const ELAPSED_TICK_MS = 500;
/** How often a queued conversation re-reads the host overview while waiting for a slot. */
const SLOT_WAIT_POLL_MS = 3_000;
/** How often the runtime is re-checked while the official App is mounted. */
export const RUNTIME_MONITOR_MS = 10_000;

interface UseAgentRuntimeOptions {
  workspaceId: string;
  sessionId: string;
  runtimeApi: AgentRuntimeApi;
  appLoader: OpenCodeAppLoader;
  /** Set false when rendering native React chat so the legacy `@opencode/app` bundle is not fetched. */
  loadApp?: boolean;
  /** Auto-title callback invoked when a background-launched cold prompt succeeds. */
  onFirstPrompt?: (text: string, productSessionId?: string) => void;
}

function quotaInfoFromQueue(item: QueuedHostView, overview: HostOverview | null): AgentQuotaInfo {
  const hostsList = overview?.hosts ?? [];
  const isPlatform = item.reason === "platform_capacity";
  return {
    scope: isPlatform ? "platform" : "user",
    limit: isPlatform ? (overview?.platform?.limit ?? 0) : (overview?.limit ?? 2),
    activeCount: isPlatform ? (overview?.platform?.activeCount ?? 0) : (overview?.activeCount ?? 0),
    active: hostsList
      .filter((host) => host.holdsSlot)
      .map((host) => ({
        productSessionId: host.productSessionId,
        workspaceId: host.workspaceId,
        name: host.name ?? host.productSessionId,
        state: host.state,
        lastActiveAt: host.lastActiveAt,
      })),
  };
}

/**
 * Drives one session's Agent runtime:
 *   open (control plane) → load the official App for the runtime pin → mount.
 * `continue` asks for a sandbox when the session is cold.
 *
 * Once the App is mounted the hook keeps watching: it re-checks the runtime
 * now and then, at once when the window regains focus or the network returns,
 * and whenever the App's own traffic hits an error (gateway-watch). Only a
 * confirmed change from the control plane takes the App down; a check that
 * cannot reach the control plane is counted, not obeyed.
 */
export function useAgentRuntime({ workspaceId, sessionId, runtimeApi, appLoader, loadApp = true, onFirstPrompt }: UseAgentRuntimeOptions) {
  // Started from the browser's own connection state: a page opened offline says so from the first moment.
  const [state, dispatch] = useReducer(
    agentRuntimeReducer,
    undefined,
    (): AgentRuntimeState => ({ ...initialAgentRuntimeState, online: typeof navigator === "undefined" || navigator.onLine }),
  );
  const [openAttempt, setOpenAttempt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const checkController = useRef<AbortController | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const onFirstPromptRef = useRef(onFirstPrompt);
  onFirstPromptRef.current = onFirstPrompt;
  const busy = isRuntimeBusy(state.status);
  const mounted = isRuntimeMounted(state.status);
  const hosts = useHostOverview();
  const queuedItem = hosts.queueOf?.(sessionId) ?? null;
  const serverQueueMode = hosts.overview?.queue !== undefined;
  const queuedItemRef = useRef(queuedItem);
  queuedItemRef.current = queuedItem;
  const serverQueueModeRef = useRef(serverQueueMode);
  serverQueueModeRef.current = serverQueueMode;
  const hostsOverviewRef = useRef(hosts.overview);
  hostsOverviewRef.current = hosts.overview;
  const hostsHasQueuedRef = useRef(Boolean(hosts.hasQueued));
  hostsHasQueuedRef.current = Boolean(hosts.hasQueued);
  const hostsHostOfRef = useRef(hosts.hostOf);
  hostsHostOfRef.current = hosts.hostOf;
  const hostsSupportedRef = useRef(hosts.supported);
  hostsSupportedRef.current = hosts.supported;
  const hostsRefreshRef = useRef(hosts.refresh);
  hostsRefreshRef.current = hosts.refresh;
  const hostsVersionRef = useRef(hosts.version);
  hostsVersionRef.current = hosts.version;
  const waitFromVersion = useRef(0);
  const autoTriggeredVersion = useRef(0);
  const restoredDraftSeq = useRef(0);
  const lastSeenReleaseSeq = useRef(hosts.lastRelease?.seq ?? 0);
  const [waitPaused, setWaitPaused] = useState<boolean>(() => {
    const existing = getBackgroundLaunch(workspaceId, sessionId, runtimeApi);
    return existing?.status === "queued" ? existing.waitPaused : false;
  });
  const waitPausedRef = useRef(waitPaused);
  waitPausedRef.current = waitPaused;
  const launchEpoch = useSyncExternalStore(subscribeBackgroundLaunches, getBackgroundLaunchEpoch);
  const queuePosition = queuedItem
    ? {
        position: queuedItem.userPosition,
        total: queuedItem.userTotal,
        aheadCount: queuedItem.aheadCount,
      }
    : launchEpoch >= 0 && state.status === "quota_exceeded" && !waitPaused
      ? getQueuePosition(workspaceId, sessionId, runtimeApi)
      : null;

  // Re-render twice a second while preparing, so the elapsed hint advances.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    if (queuedItemRef.current) {
      dispatch({ type: "clear_quota" });
      return;
    }
    const existing = getBackgroundLaunch(workspaceId, sessionId, runtimeApi);
    if (existing?.status === "starting") {
      dispatch({ type: "continue", now: existing.startedAt });
      if (existing.progressInfo) dispatch({ type: "progress", info: existing.progressInfo });
      return;
    }
    if (existing?.status === "queued" || existing?.status === "rejected") {
      waitFromVersion.current = hostsVersionRef.current;
      dispatch({ type: "rejected", error: existing.error });
      return;
    }
    const controller = new AbortController();
    dispatch({ type: "open", now: Date.now() });
    runtimeApi
      .open(workspaceId, sessionId, {
        signal: controller.signal,
        onProgress: (info) => dispatch({ type: "progress", info }),
      })
      .then(
        (info) => dispatch({ type: "settled", info }),
        (error: unknown) => {
          waitFromVersion.current = hostsVersionRef.current;
          if (classifyRuntimeError(error) === "quota_exceeded" && !serverQueueModeRef.current) {
            registerQueuedBackgroundLaunch({
              workspaceId,
              sessionId,
              prompt: pendingPromptRef.current,
              runtimeApi,
              error,
              waitPaused: !hostsSupportedRef.current,
              onHostChanged: () => void hostsRefreshRef.current(),
              onFirstPrompt: (text, id) => onFirstPromptRef.current?.(text, id),
            });
          }
          dispatch({ type: "rejected", error });
        },
      );
    return () => controller.abort();
  }, [runtimeApi, workspaceId, sessionId, openAttempt]);

  // The App build is tied to the session's runtime pin. It loads only once the
  // runtime is ready: a cold or still-starting session already reports a pin but
  // has nothing for the App to connect to.
  const mountable = state.status === "ready" || state.status === "app_loading";
  const runtimePin = mountable && state.info?.state === "ready" ? state.info.runtimePin : null;
  const appFailed = state.status === "app_error";
  useEffect(() => {
    if (!loadApp || !runtimePin || state.app || appFailed) return;
    let cancelled = false;
    dispatch({ type: "app_loading" });
    appLoader(runtimePin).then(
      (app) => {
        if (!cancelled) dispatch({ type: "app_loaded", app });
      },
      (error: unknown) => {
        if (!cancelled) dispatch({ type: "app_failed", error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [appLoader, loadApp, runtimePin, state.app, appFailed]);

  /** Asks the control plane what became of the runtime. One check at a time. */
  const check = useCallback(async () => {
    if (checkController.current) return;
    const controller = new AbortController();
    checkController.current = controller;
    try {
      let info = await runtimeApi.get(workspaceId, sessionId, { signal: controller.signal });
      if (info.state === "starting" || info.state === "restoring") {
        info = await awaitRuntimeSettled(info, workspaceId, sessionId, { signal: controller.signal });
      }
      if (!controller.signal.aborted) dispatch({ type: "runtime_changed", info });
    } catch (error) {
      if (controller.signal.aborted) return;
      // A refusal is a decision to show; anything else is a connection problem.
      const failure = toRuntimeError(error, runtimePath(workspaceId, sessionId));
      if (isRuntimeRefusal(failure.code)) dispatch({ type: "rejected", error: failure });
      else dispatch({ type: "runtime_check_failed" });
    } finally {
      if (checkController.current === controller) checkController.current = null;
    }
  }, [runtimeApi, workspaceId, sessionId]);

  useEffect(() => {
    // The browser's own connection matters in every status: the banner also sits above the cards.
    const onOnline = () => dispatch({ type: "online", value: true });
    const onOffline = () => dispatch({ type: "online", value: false });
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  useEffect(() => {
    if (!mounted) return;
    const whenVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    const onOnline = () => void check();
    const timer = setInterval(whenVisible, RUNTIME_MONITOR_MS);
    document.addEventListener("visibilitychange", whenVisible);
    window.addEventListener("online", onOnline);
    // Another window in front of this one changes nothing the page can see, but the runtime may have changed meanwhile.
    window.addEventListener("focus", whenVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", whenVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", whenVisible);
    };
  }, [mounted, check]);

  useEffect(() => {
    // Only cancel passive status checks on unmount. An in-flight `continue`
    // lives in background-launches so switching conversations mid-boot never
    // kills the host start or drops the user's queued message.
    return () => {
      checkController.current?.abort();
    };
  }, []);

  // A cold conversation is never started just because it was opened: that
  // used to wake a sleeping host (and yield another conversation's slot) on
  // every click in the rail. The history is shown with a working composer;
  // the host starts or wakes when the user sends a message (`sendFromCold`)
  // or presses 唤醒 (`continueSession`).
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(
    () => getBackgroundLaunch(workspaceId, sessionId, runtimeApi)?.prompt ?? null,
  );
  const pendingPromptRef = useRef<string | null>(null);
  pendingPromptRef.current = pendingPrompt;
  const [coldDraft, setColdDraft] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState<{ id: number; text: string; message: string } | null>(null);
  const clearRestoredDraft = useCallback(() => setRestoredDraft(null), []);

  useEffect(() => {
    const failed = takeFailedPrompt(workspaceId, sessionId);
    if (!failed) return;
    setPendingPrompt(null);
    setColdDraft(failed.prompt);
    setRestoredDraft({
      id: ++restoredDraftSeq.current,
      text: failed.prompt,
      message: failed.message,
    });
  }, [workspaceId, sessionId]);

  useEffect(() => {
    return subscribeSessionLaunch(workspaceId, sessionId, (event) => {
      if (event.type === "starting") {
        setWaitPaused(false);
        dispatch({ type: "continue", now: event.startedAt });
      } else if (event.type === "progress") {
        dispatch({ type: "progress", info: event.info });
      } else if (event.type === "settled") {
        // Any non-empty prompt has already been dispatched by background-launches.
        setPendingPrompt(null);
        dispatch({ type: "settled", info: event.info });
      } else if (event.type === "prompt_failed") {
        takeFailedPrompt(workspaceId, sessionId);
        setPendingPrompt(null);
        setColdDraft(event.prompt);
        setRestoredDraft({
          id: ++restoredDraftSeq.current,
          text: event.prompt,
          message: event.message,
        });
        void check();
      } else {
        waitFromVersion.current = hostsVersionRef.current;
        dispatch({ type: "rejected", error: event.error });
      }
    });
  }, [workspaceId, sessionId, check]);

  const launch = useCallback(
    (prompt: string | null, attachments?: ColdPromptAttachment[]) => {
      checkController.current?.abort();
      setRestoredDraft(null);
      setWaitPaused(false);
      waitFromVersion.current = hostsVersionRef.current;
      dispatch({ type: "continue", now: Date.now() });
      startBackgroundLaunch({
        workspaceId,
        sessionId,
        prompt,
        attachments,
        runtimeApi,
        serverQueueEnabled: serverQueueModeRef.current,
        getOverview: () => hostsOverviewRef.current,
        onHostChanged: () => hostsRefreshRef.current(),
        onFirstPrompt: (text, productSessionId) => onFirstPromptRef.current?.(text, productSessionId),
      });
    },
    [runtimeApi, workspaceId, sessionId],
  );

  const enqueueServerSession = useCallback(
    (prompt: string | null) => {
      checkController.current?.abort();
      setWaitPaused(false);
      setRestoredDraft(null);
      const reason = queueReasonFor(hostsOverviewRef.current, sessionId);
      void enqueueSandboxQueue({
        workspaceId,
        productSessionId: sessionId,
        prompt,
        reason,
      }).then(
        async (item) => {
          if (item) {
            setPendingPrompt(null);
            await hostsRefreshRef.current();
          } else {
            launch(prompt);
          }
        },
        (err: unknown) => {
          setPendingPrompt(null);
          if (prompt) setColdDraft(prompt);
          waitFromVersion.current = hostsVersionRef.current;
          dispatch({ type: "rejected", error: err });
        },
      );
    },
    [launch, sessionId, workspaceId],
  );

  const continueSession = useCallback(() => {
    if (queuedItemRef.current) {
      void hostsRefreshRef.current();
      return;
    }
    if (
      serverQueueModeRef.current &&
      !pendingPromptRef.current &&
      (!hosts.slotAvailableFor(sessionId) || hostsHasQueuedRef.current)
    ) {
      enqueueServerSession(null);
      return;
    }
    launch(pendingPromptRef.current);
  }, [enqueueServerSession, hosts, launch, sessionId]);

  const sendFromCold = useCallback((text: string, attachments?: ColdPromptAttachment[]) => {
    const trimmed = text.trim();
    const hasImages = Boolean(attachments && attachments.length > 0);
    if (!trimmed && !hasImages) return;
    const effectiveText = trimmed || "请分析这张图片";
    // While the 429 handoff is active, even a visible queue row may still
    // contain only the first prompt. Keep a single writer for follow-ups.
    if (hasPendingServerEnqueue(sessionId)) {
      const entry = getBackgroundLaunch(workspaceId, sessionId, runtimeApi);
      if (entry?.status === "queued" && !entry.waitPaused) {
        const next = entry.prompt ? `${entry.prompt}\n${effectiveText}` : effectiveText;
        setColdDraft(null);
        setPendingPrompt(next);
        updateBackgroundLaunchPrompt(workspaceId, sessionId, next);
        return;
      }
    }
    if (serverQueueModeRef.current && queuedItemRef.current) {
      const currentQueue = queuedItemRef.current;
      if (currentQueue.status === "dispatching") {
        setColdDraft(effectiveText);
        return;
      }
      const nextPrompt = currentQueue.prompt ? `${currentQueue.prompt}\n\n${effectiveText}` : effectiveText;
      setColdDraft(null);
      setPendingPrompt(null);
      void updateSandboxQueuePrompt(sessionId, nextPrompt).then(
        () => hostsRefreshRef.current(),
        () => {
          setColdDraft(effectiveText);
          void hostsRefreshRef.current();
        },
      );
      return;
    }
    if (
      serverQueueModeRef.current &&
      !hasPendingServerEnqueue(sessionId) &&
      (!hosts.slotAvailableFor(sessionId) || hostsHasQueuedRef.current)
    ) {
      setColdDraft(null);
      setPendingPrompt(null);
      enqueueServerSession(effectiveText);
      return;
    }
    if (stateRef.current.status === "starting" || stateRef.current.status === "restoring") {
      const nextPrompt = pendingPromptRef.current ? `${pendingPromptRef.current}\n${effectiveText}` : effectiveText;
      setColdDraft(null);
      setPendingPrompt(nextPrompt);
      updateBackgroundLaunchPrompt(workspaceId, sessionId, nextPrompt);
      return;
    }
    if (stateRef.current.status === "quota_exceeded") {
      const nextPrompt = pendingPromptRef.current ? `${pendingPromptRef.current}\n${effectiveText}` : effectiveText;
      setColdDraft(null);
      setPendingPrompt(nextPrompt);
      if (waitPausedRef.current || !getBackgroundLaunch(workspaceId, sessionId, runtimeApi)) {
        launch(nextPrompt, attachments);
      } else {
        updateBackgroundLaunchPrompt(workspaceId, sessionId, nextPrompt);
        void hostsRefreshRef.current();
      }
      return;
    }
    if (hostsSupportedRef.current && !serverQueueModeRef.current) {
      const queuedError = enqueueBehindExistingQueue({
        workspaceId,
        sessionId,
        prompt: effectiveText,
        runtimeApi,
        onHostChanged: () => void hostsRefreshRef.current(),
        onFirstPrompt: (promptText, productSessionId) => onFirstPromptRef.current?.(promptText, productSessionId),
      });
      if (queuedError) {
        checkController.current?.abort();
        setWaitPaused(false);
        setColdDraft(null);
        setPendingPrompt(effectiveText);
        waitFromVersion.current = hostsVersionRef.current;
        dispatch({ type: "rejected", error: queuedError });
        void hostsRefreshRef.current();
        return;
      }
    }
    setColdDraft(null);
    setPendingPrompt(effectiveText);
    launch(effectiveText, attachments);
  }, [enqueueServerSession, hosts, launch, runtimeApi, sessionId, workspaceId]);
  /** The chat posted the carried-over message; it must not be sent twice. */
  const consumePendingPrompt = useCallback(() => setPendingPrompt(null), []);
  // Back in the cold view with a message still unsent (the host could not
  // start): it returns to the composer instead of being sent later by surprise.
  useEffect(() => {
    if (state.status !== "cold" || !pendingPromptRef.current) return;
    setColdDraft(pendingPromptRef.current);
    setPendingPrompt(null);
  }, [state.status]);

  // Immediately re-check runtime when HostCapsule releases/sleeps this session
  // so OpencodeChat unmounts cleanly instead of polling into 410/409.
  useEffect(() => {
    const releaseEvent = hosts.lastRelease;
    if (!releaseEvent || releaseEvent.seq <= lastSeenReleaseSeq.current) return;
    lastSeenReleaseSeq.current = releaseEvent.seq;
    if (mounted && releaseEvent.sessionId === sessionId) {
      checkController.current?.abort();
      checkController.current = null;
      if (stateRef.current.info) {
        dispatch({
          type: "runtime_changed",
          info: {
            ...stateRef.current.info,
            state: "cold",
            opencodeSessionId: null,
            host: undefined,
          },
        });
      }
      void check();
    }
  }, [hosts.lastRelease, mounted, sessionId, check]);

  // Also trigger an immediate check whenever overview refreshes show a previously live host
  // was yielded/paused by the backend (unmounting OpencodeChat right away) OR when a cold
  // session acquires a live host in another tab / server queue (upgrading to OpencodeChat).
  const hostStateNow = hosts.stateOf(sessionId);
  const hostWasLiveRef = useRef(false);
  const prevObservedHostStateRef = useRef<{ sessionId: string; state: typeof hostStateNow }>({
    sessionId,
    state: hostStateNow,
  });
  useEffect(() => {
    const prev = prevObservedHostStateRef.current;
    const prevState = prev.sessionId === sessionId ? prev.state : hostStateNow;
    prevObservedHostStateRef.current = { sessionId, state: hostStateNow };

    if (!hosts.supported || !hosts.overview) {
      hostWasLiveRef.current = false;
      return;
    }
    if (hostStateNow === "starting" || hostStateNow === "running" || hostStateNow === "idle") {
      if (
        !mounted &&
        stateRef.current.status === "cold" &&
        (hostStateNow === "running" || hostStateNow === "idle") &&
        prevState !== hostStateNow
      ) {
        void check();
      }
      hostWasLiveRef.current = mounted;
      return;
    }
    if (
      mounted &&
      hostWasLiveRef.current &&
      (hostStateNow === "pausing" || hostStateNow === "releasing" || hostStateNow === "sleeping" || hostStateNow === "none")
    ) {
      hostWasLiveRef.current = false;
      checkController.current?.abort();
      checkController.current = null;
      if (stateRef.current.info) {
        dispatch({
          type: "runtime_changed",
          info: {
            ...stateRef.current.info,
            state: "cold",
            opencodeSessionId: null,
            host: undefined,
          },
        });
      }
      void check();
    }
  }, [sessionId, mounted, hosts.supported, hosts.overview, hostStateNow, check]);

  // Keep a display-only copy across the gap between queue removal and
  // transcript attachment. Never put it in pendingPrompt (which sends a POST).
  const [lastQueueItem, setLastQueueItem] = useState(queuedItem);
  const attaching = hostStateNow === "running" || hostStateNow === "starting";
  useEffect(() => {
    if (queuedItem || !attaching) setLastQueueItem(queuedItem);
  }, [queuedItem, attaching]);
  const attachingPrompt = !queuedItem && attaching && lastQueueItem?.productSessionId === sessionId
    && lastQueueItem.workspaceId === workspaceId ? lastQueueItem.prompt : null;

  const prevQueueRef = useRef<{ key: string; hadItem: boolean }>({ key: `${workspaceId}:${sessionId}`, hadItem: Boolean(queuedItem) });
  useEffect(() => {
    const key = `${workspaceId}:${sessionId}`;
    if (prevQueueRef.current.key !== key) {
      prevQueueRef.current = { key, hadItem: Boolean(queuedItem) };
      return;
    }
    if (prevQueueRef.current.hadItem && !queuedItem) {
      prevQueueRef.current.hadItem = false;
      if (hostsHostOfRef.current(sessionId) !== null) {
        setPendingPrompt(null);
        void check();
      } else if (stateRef.current.status === "quota_exceeded") {
        dispatch({ type: "clear_quota" });
        void check();
      }
      return;
    }
    if (queuedItem) {
      prevQueueRef.current.hadItem = true;
      if (pendingPromptRef.current) setPendingPrompt(null);
    }
  }, [workspaceId, sessionId, queuedItem, hosts.version, check]);

  // "自动排队等待空位": while on quota_exceeded with a supported broker,
  // automatically watch the host overview (unless the user explicitly paused).
  // The moment any busy host finishes (becomes idle/bound) or is released,
  // `continueSession()` runs automatically so the user does not stay stuck.
  const waitingForSlot = Boolean(queuedItem) || (state.status === "quota_exceeded" && !waitPaused && hosts.supported);
  const waitForSlot = useCallback(() => {
    waitFromVersion.current = hostsVersionRef.current;
    setWaitPaused(false);
    setBackgroundLaunchWaitPaused(workspaceId, sessionId, false);
  }, [workspaceId, sessionId]);
  const cancelling = useRef(false);
  const cancelWaitForSlot = useCallback(async () => {
    const serverQueuedItem = queuedItemRef.current;
    if (serverQueuedItem || serverQueueModeRef.current) {
      if (cancelling.current) return;
      cancelling.current = true;
      const enqueue = pendingServerEnqueue(sessionId);
      const localPrompt = getBackgroundLaunch(workspaceId, sessionId, runtimeApi)?.prompt;
      // Detach the 429 handoff. This handler is the sole DELETE writer, even
      // when the user changes conversations before POST acknowledges the row.
      if (enqueue) clearBackgroundLaunch(workspaceId, sessionId);
      setPendingPrompt(null);
      try {
        const item = serverQueuedItem ?? (await enqueue);
        if (!item) throw new Error("Queue entry unavailable");
        const result = await cancelSandboxQueue(sessionId, item.queueId);
        if (!result.cancelled) throw new Error("Queue cancellation unconfirmed");
        const returned = result.prompt ?? item.prompt;
        // Preserve additions made locally while the enqueue was in flight.
        const draft = localPrompt && (!returned || localPrompt.startsWith(returned + "\n"))
          ? localPrompt : returned;
        if (draft) restoreCancelledPrompt(workspaceId, sessionId, draft);
        setWaitPaused(true);
        dispatch({ type: "clear_quota" });
        return true;
      } finally {
        cancelling.current = false;
        void hostsRefreshRef.current();
        void check();
      }
    }
    setWaitPaused(true);
    setBackgroundLaunchWaitPaused(workspaceId, sessionId, true);
  }, [workspaceId, sessionId, runtimeApi, check]);
  const hostsRefresh = hosts.refresh;
  useEffect(() => {
    if (!waitingForSlot || serverQueueMode) return;
    const timer = setInterval(() => void hostsRefresh(), SLOT_WAIT_POLL_MS);
    return () => clearInterval(timer);
  }, [waitingForSlot, serverQueueMode, hostsRefresh]);
  // Fallback auto-resume when using a custom HostOverviewContext provider that does
  // not call `advanceQueuedLaunches` itself. Never cut ahead of `background-launches`
  // FIFO ordering when a launch entry is managed there.
  const hasManagedQueueEntry = launchEpoch >= 0 && getBackgroundLaunch(workspaceId, sessionId, runtimeApi) !== null;
  const slotFree =
    !serverQueueMode &&
    waitingForSlot &&
    !hasManagedQueueEntry &&
    hosts.version > waitFromVersion.current &&
    hosts.slotAvailableFor(sessionId);
  useEffect(() => {
    if (!slotFree || autoTriggeredVersion.current === hosts.version) return;
    autoTriggeredVersion.current = hosts.version;
    continueSession();
  }, [slotFree, hosts.version, continueSession]);

  // Keep the rail dots and the capsule in step with what this conversation just did.
  useEffect(() => {
    if (state.status === "ready" || state.status === "cold" || state.status === "quota_exceeded") void hostsRefresh();
  }, [state.status, hostsRefresh]);

  const retry = useCallback(() => {
    clearBackgroundLaunch(workspaceId, sessionId);
    checkController.current?.abort();
    setRestoredDraft(null);
    setOpenAttempt((attempt) => attempt + 1);
  }, [workspaceId, sessionId]);

  /** What the App's own traffic met at the Gateway. The runtime check decides what it means. */
  const onGatewaySignal = useCallback(
    (signal: GatewaySignal) => {
      if (signal.kind === "network" || signal.kind === "ok") {
        dispatch({ type: "gateway_signal", signal: signal.kind });
        return;
      }
      void check();
    },
    [check],
  );

  /** Hides the "gateway lost" notice so the App gets another chance to reconnect. */
  const resetGatewayFailures = useCallback(() => dispatch({ type: "gateway_signal", signal: "ok" }), []);

  /** An iframe App reports its build on load; it has to be the pin the runtime runs (gate I3). */
  const reportAppPin = useCallback((pinId: string) => {
    const expected = stateRef.current.info?.runtimePin;
    if (expected && pinId !== expected) {
      dispatch({
        type: "app_failed",
        error: new OpenCodeAppError("pin_mismatch", `OpenCode App page reports pin ${pinId}, expected ${expected}`, {
          appPin: pinId,
        }),
      });
    }
  }, []);

  /** Dismiss a sticky launch rejection (402/503/504) and return to read-only cold history (U66). */
  const dismissRejection = useCallback(() => {
    clearRejectedBackgroundLaunch(workspaceId, sessionId);
    void check();
  }, [check, sessionId, workspaceId]);

  const elapsedMs = busy && state.busySince !== null ? Math.max(0, now - state.busySince) : 0;

  const serverQuota = queuedItem ? quotaInfoFromQueue(queuedItem, hosts.overview) : state.quota;

  return {
    ...state,
    mounted,
    elapsedMs,
    pinMismatch: isOpenCodePinMismatch(state),
    serverQueueItem: queuedItem,
    attachingPrompt,
    serverQuota,
    continueSession,
    sendFromCold,
    dismissRejection,
    pendingPrompt,
    consumePendingPrompt,
    coldDraft,
    restoredDraft,
    clearRestoredDraft,
    waitingForSlot,
    waitForSlot,
    cancelWaitForSlot,
    queuePosition,
    retry,
    checkNow: check,
    onGatewaySignal,
    resetGatewayFailures,
    reportAppPin,
  };
}

export type AgentRuntimeController = ReturnType<typeof useAgentRuntime>;

export type { AgentRuntimeState };
