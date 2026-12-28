import {
  AgentRuntimeError,
  classifyRuntimeError,
  type AgentBillingInfo,
  type AgentQuotaInfo,
  type AgentRuntimeErrorCode,
  type AgentRuntimeInfo,
} from "@/api/opencode-runtime";
import { OpenCodeAppError, type OpenCodeAppErrorCode } from "./opencode/manifest";
import type { LoadedOpenCodeApp } from "./opencode/load-opencode-app";

/**
 * What the Agent area shows for one session. The control plane decides which
 * runtime state a session is in; the frontend only maps it to a status.
 */
export type AgentRuntimeStatus =
  | "resolving"
  | "starting"
  | "restoring"
  | "ready"
  | "cold"
  | "quota_exceeded"
  | "billing_rejected"
  | "forbidden"
  | "unauthorized"
  | "unavailable"
  | "timeout"
  | "failed"
  | "app_loading"
  | "app_error";

export type AgentRuntimeFailureCode = AgentRuntimeErrorCode | OpenCodeAppErrorCode;

export interface AgentRuntimeState {
  status: AgentRuntimeStatus;
  /** Session mapping once the control plane answered. */
  info: AgentRuntimeInfo | null;
  progress: string | null;
  /** When the current `open` / `continue` call began (ms epoch), for the elapsed hint. */
  busySince: number | null;
  /** Machine-readable reason behind an error status. */
  code: AgentRuntimeFailureCode | null;
  detail: string | null;
  app: LoadedOpenCodeApp | null;
  /** The pin the App build said it is: the loaded build's, or the one a mismatched build reported. */
  appPin: string | null;
  /**
   * The official App had been mounted before the runtime changed. Copy then
   * says the conversation was interrupted instead of being prepared.
   */
  interrupted: boolean;
  /** Billing details of a refusal, when the control plane sent any. */
  billing: AgentBillingInfo | null;
  /** Who holds the sandboxes, when a quota refusal said. */
  quota: AgentQuotaInfo | null;
  /** Consecutive runtime checks in a row that could not reach the control plane. */
  unreachable: number;
  /** Consecutive requests of the App that the Gateway did not answer. */
  gatewayFailures: number;
  online: boolean;
}

export type AgentRuntimeAction =
  | { type: "open"; now: number }
  | { type: "continue"; now: number }
  | { type: "progress"; info: AgentRuntimeInfo }
  | { type: "settled"; info: AgentRuntimeInfo }
  | { type: "rejected"; error: unknown }
  /** A check while the App is mounted reported the session's runtime again. */
  | { type: "runtime_changed"; info: AgentRuntimeInfo }
  /** A check could not reach the control plane: not a state, only counted. */
  | { type: "runtime_check_failed" }
  | { type: "gateway_signal"; signal: "ok" | "network" }
  | { type: "online"; value: boolean }
  | { type: "app_loading" }
  | { type: "app_loaded"; app: LoadedOpenCodeApp }
  | { type: "app_failed"; error: unknown }
  | { type: "clear_quota" };

export const initialAgentRuntimeState: AgentRuntimeState = {
  status: "resolving",
  info: null,
  progress: null,
  busySince: null,
  code: null,
  detail: null,
  app: null,
  appPin: null,
  interrupted: false,
  billing: null,
  quota: null,
  unreachable: 0,
  gatewayFailures: 0,
  online: true,
};

const STATUS_BY_CODE: Record<AgentRuntimeErrorCode, Exclude<AgentRuntimeStatus, "app_error">> = {
  quota_exceeded: "quota_exceeded",
  billing_rejected: "billing_rejected",
  forbidden: "forbidden",
  unauthorized: "unauthorized",
  not_found: "unavailable",
  timeout: "timeout",
  failed: "failed",
};

/** The runtime was ready, so the App is loaded, loading or failed to load. */
function isMounted(status: AgentRuntimeStatus): boolean {
  return status === "ready" || status === "app_loading" || status === "app_error";
}

function describe(error: unknown): string {
  if (error instanceof OpenCodeAppError || error instanceof Error) return error.message;
  return String(error);
}

function isCancel(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function progressState(info: AgentRuntimeInfo, now: number | null): AgentRuntimeState {
  return {
    ...initialAgentRuntimeState,
    status: info.state === "restoring" ? "restoring" : "starting",
    info,
    progress: info.progress,
    busySince: now,
  };
}

function settledState(info: AgentRuntimeInfo, now: number | null): AgentRuntimeState {
  switch (info.state) {
    case "ready":
      // Without a pin there is no official App build to load, and without an
      // OpenCode session there is nothing to point it at (gate I3).
      if (!info.runtimePin || !info.opencodeSessionId) {
        return {
          ...initialAgentRuntimeState,
          status: "failed",
          code: "failed",
          info,
          detail: `The control plane reported a ready runtime without ${info.runtimePin ? "an OpenCode session id" : "a pin"}.`,
        };
      }
      return { ...initialAgentRuntimeState, status: "ready", info };
    case "cold":
      return { ...initialAgentRuntimeState, status: "cold", info };
    case "failed":
      return {
        ...initialAgentRuntimeState,
        status: "failed",
        code: "failed",
        info,
        detail: info.error ?? "The control plane reported the runtime as failed.",
      };
    case "starting":
    case "restoring":
      return progressState(info, now);
  }
}

/** What survives every change of status: the browser's own connection state. */
export function agentRuntimeReducer(state: AgentRuntimeState, action: AgentRuntimeAction): AgentRuntimeState {
  switch (action.type) {
    case "open":
      return { ...initialAgentRuntimeState, busySince: action.now, online: state.online };
    case "continue":
      // Interrupted cold → restore the previous host; first-time cold → start one.
      return {
        ...initialAgentRuntimeState,
        status: state.interrupted ? "restoring" : "starting",
        busySince: action.now,
        online: state.online,
        interrupted: state.interrupted,
      };
    case "progress":
      return { ...progressState(action.info, state.busySince), online: state.online, interrupted: state.interrupted };
    case "settled":
      return { ...settledState(action.info, state.busySince), online: state.online, interrupted: state.interrupted };
    case "rejected": {
      if (isCancel(action.error)) return state;
      const code = classifyRuntimeError(action.error);
      const refusal = action.error instanceof AgentRuntimeError ? action.error : null;
      return {
        ...initialAgentRuntimeState,
        status: STATUS_BY_CODE[code],
        code,
        detail: describe(action.error),
        billing: refusal?.billing ?? null,
        quota: refusal?.quota ?? null,
        online: state.online,
        // A refusal that arrives while the App is mounted interrupted the conversation.
        interrupted: isMounted(state.status),
      };
    }
    case "runtime_changed": {
      const interrupted = isMounted(state.status);
      if (action.info.state === "ready") {
        if (!interrupted) return { ...settledState(action.info, state.busySince), online: state.online };
        // The runtime stays ready: keep the loaded App when it is still the right pin.
        const samePin = state.info?.runtimePin === action.info.runtimePin;
        return {
          ...state,
          info: action.info,
          unreachable: 0,
          app: samePin ? state.app : null,
          appPin: samePin ? state.appPin : null,
          // A runtime upgraded to another pin needs the build of that pin, which remounts the App.
          status: samePin ? state.status : "ready",
          interrupted: samePin ? state.interrupted : true,
        };
      }
      return { ...settledState(action.info, state.busySince), online: state.online, interrupted };
    }
    case "runtime_check_failed":
      return { ...state, unreachable: state.unreachable + 1 };
    case "gateway_signal":
      return {
        ...state,
        gatewayFailures: action.signal === "ok" ? 0 : state.gatewayFailures + 1,
      };
    case "clear_quota":
      return {
        ...initialAgentRuntimeState,
        status: "cold",
        info: state.info,
        online: state.online,
      };
    case "online":
      return { ...state, online: action.value };
    case "app_loading":
      return { ...state, status: "app_loading" };
    case "app_loaded":
      return { ...state, status: "ready", app: action.app, appPin: action.app.pinId };
    case "app_failed": {
      const error = action.error;
      const reported = error instanceof OpenCodeAppError ? error.appPin : null;
      return {
        ...state,
        status: "app_error",
        code: error instanceof OpenCodeAppError ? error.code : "load_failed",
        detail: describe(error),
        // A build that reported another pin is named by that pin, not by the manifest that announced it.
        appPin: reported ?? state.appPin,
      };
    }
  }
}

/** The loaded App must be the build of the pin the runtime runs (gate I3). */
export function isOpenCodePinMismatch(state: AgentRuntimeState): boolean {
  return state.status === "ready" && !!state.app && !!state.info?.runtimePin && state.app.pinId !== state.info.runtimePin;
}

/** Statuses in which the runtime is still being prepared and elapsed time is worth showing. */
export function isRuntimeBusy(status: AgentRuntimeStatus): boolean {
  return status === "resolving" || status === "starting" || status === "restoring";
}

/** Statuses in which the official App is mounted, or being loaded for the slot. */
export function isRuntimeMounted(status: AgentRuntimeStatus): boolean {
  return isMounted(status);
}

/** After this many unanswered requests in a row the App is assumed to have lost the Gateway. */
export const GATEWAY_FAILURE_THRESHOLD = 3;
/** After this many failed checks in a row the control plane is assumed unreachable. */
export const UNREACHABLE_CHECK_THRESHOLD = 3;
