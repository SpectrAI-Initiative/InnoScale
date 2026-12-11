import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import {
  awaitRuntimeSettled,
  isRuntimeRefusal,
  runtimePath,
  toRuntimeError,
  type AgentRuntimeApi,
} from "@/api/opencode-runtime";
import type { GatewaySignal } from "./gateway-watch";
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
/** How often the runtime is re-checked while the official App is mounted. */
export const RUNTIME_MONITOR_MS = 10_000;

interface UseAgentRuntimeOptions {
  workspaceId: string;
  sessionId: string;
  runtimeApi: AgentRuntimeApi;
  appLoader: OpenCodeAppLoader;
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
export function useAgentRuntime({ workspaceId, sessionId, runtimeApi, appLoader }: UseAgentRuntimeOptions) {
  // Started from the browser's own connection state: a page opened offline says so from the first moment.
  const [state, dispatch] = useReducer(
    agentRuntimeReducer,
    undefined,
    (): AgentRuntimeState => ({ ...initialAgentRuntimeState, online: typeof navigator === "undefined" || navigator.onLine }),
  );
  const [openAttempt, setOpenAttempt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const continueController = useRef<AbortController | null>(null);
  const checkController = useRef<AbortController | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const busy = isRuntimeBusy(state.status);
  const mounted = isRuntimeMounted(state.status);

  // Re-render twice a second while preparing, so the elapsed hint advances.
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(Date.now()), ELAPSED_TICK_MS);
    return () => clearInterval(timer);
  }, [busy]);

  useEffect(() => {
    const controller = new AbortController();
    dispatch({ type: "open", now: Date.now() });
    runtimeApi
      .open(workspaceId, sessionId, {
        signal: controller.signal,
        onProgress: (info) => dispatch({ type: "progress", info }),
      })
      .then(
        (info) => dispatch({ type: "settled", info }),
        (error: unknown) => dispatch({ type: "rejected", error }),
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
    if (!runtimePin || state.app || appFailed) return;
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
  }, [appLoader, runtimePin, state.app, appFailed]);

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
    return () => {
      continueController.current?.abort();
      checkController.current?.abort();
    };
  }, []);

  const continueSession = useCallback(() => {
    continueController.current?.abort();
    checkController.current?.abort();
    const controller = new AbortController();
    continueController.current = controller;
    dispatch({ type: "continue", now: Date.now() });
    runtimeApi
      .continue(workspaceId, sessionId, {
        signal: controller.signal,
        onProgress: (info) => dispatch({ type: "progress", info }),
      })
      .then(
        (info) => dispatch({ type: "settled", info }),
        (error: unknown) => dispatch({ type: "rejected", error }),
      );
  }, [runtimeApi, workspaceId, sessionId]);

  // 新建/打开会话若被判定为 cold（无运行中沙箱），自动启动沙箱进入对话，
  // 不再让用户手动点「启动沙箱并继续对话」。每个 session 只自动触发一次，
  // 之后即便启动失败也不重复，避免死循环；用户仍可用卡片上的按钮手动重试。
  const autoContinuedRef = useRef<string | null>(null);
  useEffect(() => {
    if (state.status !== "cold") return;
    const key = `${workspaceId}:${sessionId}`;
    if (autoContinuedRef.current === key) return;
    autoContinuedRef.current = key;
    continueSession();
  }, [state.status, workspaceId, sessionId, continueSession]);

  const retry = useCallback(() => {
    continueController.current?.abort();
    checkController.current?.abort();
    setOpenAttempt((attempt) => attempt + 1);
  }, []);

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

  const elapsedMs = busy && state.busySince !== null ? Math.max(0, now - state.busySince) : 0;

  return {
    ...state,
    mounted,
    elapsedMs,
    pinMismatch: isOpenCodePinMismatch(state),
    continueSession,
    retry,
    checkNow: check,
    onGatewaySignal,
    resetGatewayFailures,
    reportAppPin,
  };
}

export type AgentRuntimeController = ReturnType<typeof useAgentRuntime>;

export type { AgentRuntimeState };
