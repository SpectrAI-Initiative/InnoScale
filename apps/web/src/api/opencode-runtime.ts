import { resolveSafeRedirectPath } from "@/lib/auth/redirect-policy";
import { ApiError, apiRequest } from "./http";
import { parseHostState, type HostState } from "./sandbox-hosts";

/**
 * contract(xinping-liu): control-plane endpoints for the per-session runtime,
 * implemented in apps/api (`binding/runtime-routes.ts`). A 404 means a control
 * plane older than these routes: every call then ends in `AgentRuntimeError`
 * with code "not_found" and the UI says the runtime interface is not ready.
 *
 *   GET  /api/workspaces/:workspaceId/agent-sessions/:sessionId/runtime
 *        the session's runtime, for showing state and for polling while it changes
 *   POST same path, body: { intent: "open" | "continue" }
 *        "open" must not start a sandbox for a cold session; "continue" asks the
 *        control plane to ensure one (through the Broker) and restore the session
 *   → AgentRuntimeInfo (see below), or an error:
 *        429 quota_exceeded    third concurrent sandbox for this user
 *        402 billing_rejected  Billing says the user is not eligible
 *        403 forbidden         cross-tenant session or directory
 *        401 unauthorized
 *
 * Eligibility is asked on `continue` only: nothing is started for `open`, so
 * there is nothing to refuse there.
 *
 * The answers of both sides are pinned by one file, which the tests here and in
 * the control plane read: `apps/api/src/testing/fixtures/agent-runtime.json`.
 */
export type AgentRuntimeState = "ready" | "starting" | "restoring" | "cold" | "failed";

/**
 * contract(xinping-liu): what Billing contributes. It only reports balance and
 * eligibility; every field except `status` is optional and the UI works without
 * them. It rides on a runtime response and on a 402 refusal.
 */
export interface AgentBillingInfo {
  /** "insufficient": no sandbox can be started. "suspended": running sandboxes were stopped. */
  status: "insufficient" | "suspended";
  /** Billing's own reason, when it names one (e.g. "overdue", "insufficient_balance"). */
  reason: string | null;
  /** Balance as Billing formats it, e.g. "-12.40". */
  balance: string | null;
  currency: string | null;
  /** When Billing entered this state: the start of the arrears. ISO 8601. */
  since: string | null;
  /** Until when the execution state (checkpoints) is kept. Informational. ISO 8601. */
  retainedUntil: string | null;
  /** Where the user settles Billing: a same-origin path or an http(s) URL. */
  rechargeUrl: string | null;
}

/** contract(xinping-liu): who holds the sandboxes when the quota is hit. Rides on a 429 refusal. */
export interface AgentQuotaHolder {
  productSessionId: string;
  name: string;
  /** Present when the control plane says what the holder is doing. */
  workspaceId?: string;
  state?: HostState;
  lastActiveAt?: string | null;
  readyAt?: string | null;
}

export interface AgentQuotaInfo {
  /** "user" (per-account cap, default) or "platform" (cluster-wide cap). */
  scope?: "user" | "platform";
  limit: number;
  /** Total active sandboxes counted against `limit`, when reported. */
  activeCount?: number;
  active: AgentQuotaHolder[];
}

/** The session's host as the user sees it (启动中 / 运行中 / 待命中 / 已休眠 / none). */
export interface AgentRuntimeHost {
  state: HostState;
  lastActiveAt: string | null;
}

export interface AgentRuntimeInfo {
  /** productSessionId from the session mapping. */
  productSessionId: string;
  /** OpenCode session inside the sandbox. Null for a cold session until it is restored. */
  opencodeSessionId: string | null;
  /** Pin the runtime runs. The official App loaded for it must be the same pin (gate I3). */
  runtimePin: string | null;
  /** Same-origin Agent Gateway base for this session. */
  gatewayBaseUrl: string;
  state: AgentRuntimeState;
  /** Progress text while starting or restoring, when the control plane provides one. */
  progress: string | null;
  /** Reason when state is "failed". */
  error: string | null;
  /**
   * The sandbox runs without the state of its last checkpoint (what was not
   * restored). Shown beside a ready session; null otherwise.
   */
  restoreNotice: string | null;
  /** True when the sandbox fell back to a cold/rebuilt container without its last snapshot. */
  degraded?: boolean;
  /** Billing state of the account, when the control plane reports it. */
  billing: AgentBillingInfo | null;
  /** Host state, when the control plane has a broker. A cold answer with `sleeping` means "send to wake". */
  host?: AgentRuntimeHost;
  /** How this runtime was started when rebuilt/restored with L1 context bridging. */
  runtimeStatus?: "restored" | "rebuilt";
  /** True when L1 COS history was injected into the rebuilt OpenCode session. */
  contextBridged?: boolean;
  /** Machine-readable notes attached when restoring or rebuilding context. */
  restoreNotes?: string[];
}

export type AgentRuntimeIntent = "open" | "continue";

export type AgentRuntimeErrorCode =
  | "quota_exceeded"
  | "billing_rejected"
  | "forbidden"
  | "unauthorized"
  | "not_found"
  | "timeout"
  | "failed";

const KNOWN_CODES: readonly AgentRuntimeErrorCode[] = [
  "quota_exceeded",
  "billing_rejected",
  "forbidden",
  "unauthorized",
  "not_found",
  "timeout",
  "failed",
];

export class AgentRuntimeError extends Error {
  readonly code: AgentRuntimeErrorCode;
  readonly status: number;
  readonly path: string;
  /** Details from a 402 refusal, when Billing sent any. */
  readonly billing: AgentBillingInfo | null;
  /** Details from a 429 refusal, when the Broker sent any. */
  readonly quota: AgentQuotaInfo | null;

  constructor(
    code: AgentRuntimeErrorCode,
    message: string,
    status = 0,
    path = "",
    details: { billing?: AgentBillingInfo | null; quota?: AgentQuotaInfo | null } = {},
  ) {
    super(message);
    this.name = "AgentRuntimeError";
    this.code = code;
    this.status = status;
    this.path = path;
    this.billing = details.billing ?? null;
    this.quota = details.quota ?? null;
  }
}

const RUNTIME_STATES: readonly AgentRuntimeState[] = ["ready", "starting", "restoring", "cold", "failed"];
const BILLING_STATUSES: readonly AgentBillingInfo["status"][] = ["insufficient", "suspended"];

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** An ISO timestamp that really parses, or null. */
function timestamp(value: unknown): string | null {
  const candidate = text(value);
  return candidate && !Number.isNaN(Date.parse(candidate)) ? candidate : null;
}

/** A same-origin path, or an absolute http(s) URL. Anything else is dropped. */
function safeLink(value: unknown): string | null {
  const candidate = text(value);
  if (!candidate) return null;
  const path = resolveSafeRedirectPath(candidate, "");
  if (path) return path;
  try {
    const url = new URL(candidate);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Accepts a well-formed `billing` block; anything else is "Billing said nothing". */
export function parseAgentBillingInfo(value: unknown): AgentBillingInfo | null {
  const billing = record(value);
  if (!BILLING_STATUSES.some((status) => status === billing.status)) return null;
  return {
    status: billing.status as AgentBillingInfo["status"],
    reason: text(billing.reason),
    balance: text(billing.balance),
    currency: text(billing.currency),
    since: timestamp(billing.since),
    retainedUntil: timestamp(billing.retainedUntil),
    rechargeUrl: safeLink(billing.rechargeUrl),
  };
}

/** Accepts a well-formed `quota` block; anything else is null. */
export function parseAgentQuotaInfo(value: unknown): AgentQuotaInfo | null {
  const quota = record(value);
  const scope = quota.scope === "platform" ? "platform" : quota.scope === "user" ? "user" : undefined;
  if (scope !== "platform" && !Array.isArray(quota.active)) return null;
  if (scope === "platform" && typeof quota.limit !== "number") return null;
  const activeCount = typeof quota.activeCount === "number" ? quota.activeCount : undefined;
  const rawActive = Array.isArray(quota.active) ? quota.active : [];
  return {
    ...(scope ? { scope } : {}),
    limit: typeof quota.limit === "number" ? quota.limit : 2,
    ...(activeCount !== undefined ? { activeCount } : {}),
    active: rawActive.flatMap((item) => {
      const entry = record(item);
      const productSessionId = text(entry.productSessionId);
      if (!productSessionId) return [];
      const state = parseHostState(entry.state);
      const holder: AgentQuotaHolder = { productSessionId, name: text(entry.name) ?? productSessionId };
      if (text(entry.workspaceId)) holder.workspaceId = text(entry.workspaceId)!;
      if (state) holder.state = state;
      if ("lastActiveAt" in entry) holder.lastActiveAt = timestamp(entry.lastActiveAt);
      if ("readyAt" in entry) holder.readyAt = timestamp(entry.readyAt);
      return [holder];
    }),
  };
}

function parseRuntimeHost(value: unknown): AgentRuntimeHost | null {
  const host = record(value);
  const state = parseHostState(host.state);
  return state ? { state, lastActiveAt: timestamp(host.lastActiveAt) } : null;
}

/** Accepts only a well-formed AgentRuntimeInfo; anything else is a contract break, not a state. */
export function parseAgentRuntimeInfo(value: unknown, path: string): AgentRuntimeInfo {
  const entry = record(value);
  if (!RUNTIME_STATES.some((state) => state === entry.state)) {
    throw new AgentRuntimeError("failed", `Unexpected runtime response from ${path}`, 200, path);
  }
  const gatewayBaseUrl = text(entry.gatewayBaseUrl) ?? "/api/opencode";
  // A backslash is a second slash to the browser: "/\host" would leave the origin.
  if (!gatewayBaseUrl.startsWith("/") || gatewayBaseUrl.startsWith("//") || gatewayBaseUrl.includes("\\")) {
    throw new AgentRuntimeError("failed", `Runtime response has a non-same-origin gateway URL (${path})`, 200, path);
  }
  const host = parseRuntimeHost(entry.host);
  const runtimeStatus =
    entry.runtimeStatus === "restored" || entry.runtimeStatus === "rebuilt" ? entry.runtimeStatus : undefined;
  const contextBridged = entry.contextBridged === true ? true : undefined;
  const restoreNotes = Array.isArray(entry.restoreNotes)
    ? entry.restoreNotes.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
  return {
    productSessionId: text(entry.productSessionId) ?? "",
    opencodeSessionId: text(entry.opencodeSessionId),
    runtimePin: text(entry.runtimePin),
    gatewayBaseUrl,
    state: entry.state as AgentRuntimeState,
    progress: text(entry.progress),
    error: text(entry.error),
    restoreNotice: text(entry.restoreNotice),
    ...(entry.degraded === true ? { degraded: true } : {}),
    billing: parseAgentBillingInfo(entry.billing),
    ...(host ? { host } : {}),
    ...(runtimeStatus ? { runtimeStatus } : {}),
    ...(contextBridged ? { contextBridged } : {}),
    ...(restoreNotes && restoreNotes.length > 0 ? { restoreNotes } : {}),
  };
}

/** Normalizes any failure into one of the codes the UI has copy for. */
export function classifyRuntimeError(error: unknown): AgentRuntimeErrorCode {
  if (error instanceof AgentRuntimeError) return error.code;
  if (error instanceof ApiError) {
    if (error.code === "sandbox_capacity" || error.code === "sandbox_quota_exceeded" || error.code === "sandbox_queue_ahead") {
      return "quota_exceeded";
    }
    if (error.code === "sandbox_timeout" || error.status === 504) {
      return "timeout";
    }
    const code = KNOWN_CODES.find((candidate) => candidate === error.code);
    if (code) return code;
    switch (error.status) {
      case 429: return "quota_exceeded";
      case 402: return "billing_rejected";
      case 403: return "forbidden";
      case 401: return "unauthorized";
      case 404:
      case 501: return "not_found";
      default: return "failed";
    }
  }
  if (error instanceof DOMException) {
    return error.name === "TimeoutError" ? "timeout" : "failed";
  }
  return "failed";
}

export function describeRuntimeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** True for refusals that are a decision (session, Billing, quota, tenant) rather than a transport problem. */
export function isRuntimeRefusal(code: AgentRuntimeErrorCode): boolean {
  return code === "unauthorized" || code === "billing_rejected" || code === "quota_exceeded" || code === "forbidden";
}

/** Any failure of a runtime call, as one error type with everything the UI can show. */
export function toRuntimeError(error: unknown, path: string): AgentRuntimeError {
  if (error instanceof AgentRuntimeError) return error;
  const body = error instanceof ApiError ? record(error.body) : {};
  const status = error instanceof ApiError ? error.status : 0;
  const classified = classifyRuntimeError(error);
  const serverCode = error instanceof ApiError && error.code && error.code !== classified ? error.code : "";
  const message = describeRuntimeError(error);
  const detail = serverCode && !message.includes(serverCode) ? `${serverCode}: ${message}` : message;
  let quota = parseAgentQuotaInfo(body.quota);
  if (!quota && error instanceof ApiError && (error.code === "sandbox_capacity" || error.code === "sandbox_queue_ahead")) {
    quota = { scope: "platform", limit: 0, active: [] };
  }
  return new AgentRuntimeError(classified, detail, status, path, {
    billing: parseAgentBillingInfo(body.billing),
    quota,
  });
}

export interface AgentRuntimeCallOptions {
  signal?: AbortSignal;
  /** Receives each `starting` / `restoring` snapshot, so the UI can show progress. */
  onProgress?: (info: AgentRuntimeInfo) => void;
}

export interface AgentRuntimeApi {
  /** Read the session's runtime without changing it. */
  get(workspaceId: string, sessionId: string, options?: AgentRuntimeCallOptions): Promise<AgentRuntimeInfo>;
  /** Make the session readable through the Gateway. Never starts a sandbox for a cold session. */
  open(workspaceId: string, sessionId: string, options?: AgentRuntimeCallOptions): Promise<AgentRuntimeInfo>;
  /** Ensure a sandbox and restore the session so the conversation can continue. */
  continue(workspaceId: string, sessionId: string, options?: AgentRuntimeCallOptions): Promise<AgentRuntimeInfo>;
}

/** Upper bound for a cold start (the target is 60s) plus headroom. */
export const AGENT_RUNTIME_TIMEOUT_MS = 90_000;
/**
 * Upper bound for one read of the runtime. The reads run every 10 seconds
 * while the App is mounted and one at a time, so an answer that never comes
 * has to end by itself for the next read to start.
 */
export const RUNTIME_READ_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 1_500;

export function runtimePath(workspaceId: string, sessionId: string): string {
  return `/api/workspaces/${encodeURIComponent(workspaceId)}/agent-sessions/${encodeURIComponent(sessionId)}/runtime`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface SettleOptions extends AgentRuntimeCallOptions {
  /** Epoch ms after which waiting any longer is a timeout. Defaults to one `AGENT_RUNTIME_TIMEOUT_MS` from now. */
  deadline?: number;
}

/**
 * Polls the runtime while the control plane is still preparing it. A snapshot
 * that never settles ends as a `timeout` error at `deadline`, so "preparing"
 * cannot turn into waiting forever.
 */
export async function awaitRuntimeSettled(
  info: AgentRuntimeInfo,
  workspaceId: string,
  sessionId: string,
  options: SettleOptions = {},
): Promise<AgentRuntimeInfo> {
  const path = runtimePath(workspaceId, sessionId);
  const deadline = options.deadline ?? Date.now() + AGENT_RUNTIME_TIMEOUT_MS;
  let current = info;
  // The control plane may accept the request and keep preparing in the background.
  while (current.state === "starting" || current.state === "restoring") {
    options.onProgress?.(current);
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new AgentRuntimeError(
        "timeout",
        `The runtime was still ${current.state} after ${Math.round(AGENT_RUNTIME_TIMEOUT_MS / 1000)} seconds`,
        0,
        path,
      );
    }
    await delay(Math.min(POLL_INTERVAL_MS, remaining), options.signal);
    current = parseAgentRuntimeInfo(
      await apiRequest<unknown>(path, { signal: options.signal, timeoutMs: remaining }),
      path,
    );
  }
  return current;
}

async function fetchRuntime(
  workspaceId: string,
  sessionId: string,
  init: { method: "GET" | "POST"; body?: { intent: AgentRuntimeIntent }; signal?: AbortSignal; timeoutMs?: number },
): Promise<AgentRuntimeInfo> {
  const path = runtimePath(workspaceId, sessionId);
  try {
    return parseAgentRuntimeInfo(await apiRequest<unknown>(path, init), path);
  } catch (error) {
    // The caller navigating away is not a failure to show.
    if (init.signal?.aborted) throw error;
    throw toRuntimeError(error, path);
  }
}

async function ensureRuntime(
  workspaceId: string,
  sessionId: string,
  intent: AgentRuntimeIntent,
  options?: AgentRuntimeCallOptions,
): Promise<AgentRuntimeInfo> {
  // One budget for the request and for the polling after it, so the bound holds for the whole wait.
  const deadline = Date.now() + AGENT_RUNTIME_TIMEOUT_MS;
  const info = await fetchRuntime(workspaceId, sessionId, {
    method: "POST",
    body: { intent },
    signal: options?.signal,
    timeoutMs: AGENT_RUNTIME_TIMEOUT_MS,
  });
  try {
    return await awaitRuntimeSettled(info, workspaceId, sessionId, { ...options, deadline });
  } catch (error) {
    if (options?.signal?.aborted) throw error;
    throw toRuntimeError(error, runtimePath(workspaceId, sessionId));
  }
}

export const controlPlaneRuntimeApi: AgentRuntimeApi = {
  get: (workspaceId, sessionId, options) =>
    fetchRuntime(workspaceId, sessionId, { method: "GET", signal: options?.signal, timeoutMs: RUNTIME_READ_TIMEOUT_MS }),
  open: (workspaceId, sessionId, options) => ensureRuntime(workspaceId, sessionId, "open", options),
  continue: (workspaceId, sessionId, options) => ensureRuntime(workspaceId, sessionId, "continue", options),
};
