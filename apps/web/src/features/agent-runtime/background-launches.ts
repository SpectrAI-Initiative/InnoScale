import { AgentRuntimeError, classifyRuntimeError, type AgentRuntimeApi, type AgentRuntimeInfo } from "@/api/opencode-runtime";
import { enqueueSandboxQueue, queueReasonFor, slotAvailableFor, updateSandboxQueuePrompt, type HostOverview, type QueueReason } from "@/api/sandbox-hosts";

/**
 * Cold-start & send-on-ready coordinator keyed by product session, outside
 * React's mount tree.
 *
 * When a user types a question in a cold/new conversation B and switches to C
 * before B's host finishes booting, unmounting B's component must NOT abort
 * `continue` or drop the prompt: the launch finishes in the background, posts
 * the first `/prompt`, records `active-turn` for when the user returns, and
 * auto-titles B. When a 429 quota refusal puts a conversation in `queued`,
 * it keeps waiting here across session switches and automatically starts as
 * soon as a host slot frees up.
 */
export interface ColdPromptAttachment {
  name: string;
  mime: string;
  uri: string;
}

export interface BackgroundLaunch {
  key: string;
  workspaceId: string;
  sessionId: string;
  runtimeApi: AgentRuntimeApi;
  prompt: string | null;
  attachments?: ColdPromptAttachment[];
  status: "starting" | "queued" | "rejected";
  startedAt: number;
  queuedAt: number | null;
  queueSeq: number | null;
  waitPaused: boolean;
  progressInfo: AgentRuntimeInfo | null;
  error: unknown;
  onHostChanged?: () => void | Promise<HostOverview | null>;
  onFirstPrompt?: (text: string, productSessionId: string) => void;
}

export type BackgroundLaunchEvent =
  | { type: "starting"; startedAt: number }
  | { type: "progress"; info: AgentRuntimeInfo }
  | { type: "settled"; info: AgentRuntimeInfo }
  | { type: "rejected"; error: unknown }
  | { type: "prompt_failed"; prompt: string; attachments?: ColdPromptAttachment[]; status: number | null; message: string };

export interface FailedPromptRecord {
  prompt: string;
  attachments?: ColdPromptAttachment[];
  status: number | null;
  message: string;
  time: number;
}

type StoreListener = () => void;
type SessionListener = (event: BackgroundLaunchEvent) => void;

const launches = new Map<string, BackgroundLaunch>();
const bootedPrompts = new Map<string, { text: string; time: number }>();
const FAILED_PROMPT_TTL_MS = 5 * 60_000;
const PROMPT_RETRY_DELAY_MS = 600;
const failedPrompts = new Map<string, FailedPromptRecord>();
export const QUEUE_UPDATE_UNCONFIRMED = "queue_update_unconfirmed";
const HANDOFF_GRACE_MS = 12_000;
const handingOff = new Map<string, number>();
const handingOffTimers = new Map<string, ReturnType<typeof setTimeout>>();
const activePromptDispatches = new Map<string, { controller: AbortController; opencodeSessionId: string }>();

function clearHandingOff(productSessionId: string): boolean {
  const timer = handingOffTimers.get(productSessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    handingOffTimers.delete(productSessionId);
  }
  return handingOff.delete(productSessionId);
}

function clearAllHandingOff(): void {
  for (const timer of handingOffTimers.values()) clearTimeout(timer);
  handingOffTimers.clear();
  handingOff.clear();
}

function setHandingOff(productSessionId: string): void {
  const prevTimer = handingOffTimers.get(productSessionId);
  if (prevTimer !== undefined) {
    clearTimeout(prevTimer);
    handingOffTimers.delete(productSessionId);
  }
  handingOff.set(productSessionId, Date.now() + HANDOFF_GRACE_MS);
  if (typeof window !== "undefined") {
    const timer = window.setTimeout(() => {
      handingOffTimers.delete(productSessionId);
      if (handingOff.delete(productSessionId)) notifyStore();
    }, HANDOFF_GRACE_MS);
    handingOffTimers.set(productSessionId, timer);
  }
}
const storeListeners = new Set<StoreListener>();
const pendingServerEnqueues = new Map<string, ReturnType<typeof enqueueSandboxQueue>>();

export function pendingServerEnqueue(sessionId: string) {
  return pendingServerEnqueues.get(sessionId);
}

export const QUEUE_CANCELLED = "queue_cancelled";

export function restoreCancelledPrompt(workspaceId: string, sessionId: string, prompt: string) {
  const key = launchKey(workspaceId, sessionId);
  const draft = { prompt, status: null, message: QUEUE_CANCELLED };
  failedPrompts.set(key, { ...draft, time: Date.now() });
  notifySession(key, { type: "prompt_failed", ...draft });
}
const sessionListeners = new Map<string, Set<SessionListener>>();
let storeEpoch = 0;
let nextQueueSeq = 0;

/**
 * Remember the just-dispatched initial prompt for an OpenCode session so
 * `OpencodeChat` can render it immediately on mount instead of flashing an
 * empty-hero / loading card while `/message` & `/prompt` settle.
 */
export function acknowledgeBootedPrompt(opencodeSessionId: string, through: number) {
  const seed = bootedPrompts.get(opencodeSessionId);
  if (seed && seed.time <= through) bootedPrompts.delete(opencodeSessionId);
}

export function getBootedPrompt(opencodeSessionId: string): { text: string; time: number } | null {
  const entry = bootedPrompts.get(opencodeSessionId);
  if (!entry) return null;
  if (Date.now() - entry.time > 60_000) {
    bootedPrompts.delete(opencodeSessionId);
    return null;
  }
  return entry;
}

/** Consume an unsent cold-boot prompt that failed `/prompt` dispatch so the UI can restore it. */
export function takeFailedPrompt(workspaceId: string, sessionId: string): FailedPromptRecord | null {
  const key = launchKey(workspaceId, sessionId);
  const entry = failedPrompts.get(key);
  if (!entry) return null;
  failedPrompts.delete(key);
  if (Date.now() - entry.time > FAILED_PROMPT_TTL_MS) return null;
  return entry;
}

function activeTurnKey(opencodeSessionId: string): string {
  return `innoscale:active-turn:${opencodeSessionId}`;
}

export function launchKey(workspaceId: string, sessionId: string): string {
  return `${workspaceId}:${sessionId}`;
}

function notifyStore(): void {
  storeEpoch += 1;
  for (const listener of storeListeners) listener();
}

function notifySession(key: string, event: BackgroundLaunchEvent): void {
  const listeners = sessionListeners.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener(event);
}

/** Monotonic version for `useSyncExternalStore` (never allocates on read). */
export function getBackgroundLaunchEpoch(): number {
  return storeEpoch;
}

export function subscribeBackgroundLaunches(listener: StoreListener): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function subscribeSessionLaunch(
  workspaceId: string,
  sessionId: string,
  listener: SessionListener,
): () => void {
  const key = launchKey(workspaceId, sessionId);
  let set = sessionListeners.get(key);
  if (!set) {
    set = new Set();
    sessionListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = sessionListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) sessionListeners.delete(key);
  };
}

/** Returns the launch for this session only when it came from the same `runtimeApi` instance. */
export function getBackgroundLaunch(
  workspaceId: string,
  sessionId: string,
  runtimeApi: AgentRuntimeApi,
): BackgroundLaunch | null {
  const entry = launches.get(launchKey(workspaceId, sessionId));
  return entry && entry.runtimeApi === runtimeApi ? entry : null;
}

/** True while any launch for this product session is currently starting a host. */
export function hasStartingBackgroundLaunch(productSessionId: string): boolean {
  for (const entry of launches.values()) {
    if (entry.sessionId === productSessionId && entry.status === "starting") return true;
  }
  return false;
}

/**
 * True while a finished cold-boot with an initial prompt is handing off to
 * OpenCode `/prompt` so the UI shows `running` immediately instead of flashing
 * `bound`/`idle` before Gateway `markBusy` lands in the host overview.
 */
export function hasHandingOffBackgroundLaunch(productSessionId: string): boolean {
  const until = handingOff.get(productSessionId);
  if (until === undefined) return false;
  if (Date.now() >= until) {
    clearHandingOff(productSessionId);
    return false;
  }
  return true;
}

/** True while any launch for this product session is actively waiting in the queue. */
export function hasQueuedBackgroundLaunch(productSessionId: string): boolean {
  for (const entry of launches.values()) {
    if (entry.sessionId === productSessionId && entry.status === "queued" && !entry.waitPaused) return true;
  }
  return false;
}

/** True while any session is starting, handing off to `/prompt`, or actively waiting in the queue. */
export function hasActiveBackgroundLaunches(): boolean {
  for (const entry of launches.values()) {
    if (entry.status === "starting" || (entry.status === "queued" && !entry.waitPaused)) return true;
  }
  const now = Date.now();
  for (const until of handingOff.values()) {
    if (now < until) return true;
  }
  return false;
}

interface RegisterQueuedInput {
  workspaceId: string;
  sessionId: string;
  prompt: string | null;
  runtimeApi: AgentRuntimeApi;
  error: unknown;
  waitPaused?: boolean;
  onHostChanged?: () => void;
  onFirstPrompt?: (text: string, productSessionId: string) => void;
}

/** True while a 429->server queue handoff POST /api/sandbox/queue is still in flight for `productSessionId`. */
export function hasPendingServerEnqueue(productSessionId: string): boolean {
  return pendingServerEnqueues.has(productSessionId);
}

/** True while any session in the coordinator is currently starting a host. */
export function hasAnyStartingBackgroundLaunch(): boolean {
  for (const entry of launches.values()) {
    if (entry.status === "starting") return true;
  }
  return false;
}

/** Active queued launches ordered strictly FIFO by queue sequence. */
export function getActiveQueue(runtimeApi?: AgentRuntimeApi): BackgroundLaunch[] {
  return [...launches.values()]
    .filter(
      (entry) =>
        entry.status === "queued" &&
        !entry.waitPaused &&
        (!runtimeApi || entry.runtimeApi === runtimeApi),
    )
    .sort(
      (a, b) =>
        (a.queueSeq ?? Number.MAX_SAFE_INTEGER) - (b.queueSeq ?? Number.MAX_SAFE_INTEGER) ||
        (a.queuedAt ?? 0) - (b.queuedAt ?? 0),
    );
}

/** 1-based FIFO position for an actively queued session, or null if not queued. */
export function getQueuePosition(
  workspaceId: string,
  sessionId: string,
  runtimeApi?: AgentRuntimeApi,
): { position: number; total: number } | null {
  const key = launchKey(workspaceId, sessionId);
  const queue = getActiveQueue(runtimeApi);
  const idx = queue.findIndex((entry) => entry.key === key);
  return idx >= 0 ? { position: idx + 1, total: queue.length } : null;
}

/** Record a quota-refused session in the queue so it can drive rail state and auto-advance across switches. */
export function registerQueuedBackgroundLaunch({
  workspaceId,
  sessionId,
  prompt,
  runtimeApi,
  error,
  waitPaused = false,
  onHostChanged,
  onFirstPrompt,
}: RegisterQueuedInput): void {
  const key = launchKey(workspaceId, sessionId);
  const existing = launches.get(key);
  if (existing && existing.runtimeApi === runtimeApi && existing.status === "starting") return;
  const preservedPrompt = prompt ?? (existing && existing.runtimeApi === runtimeApi ? existing.prompt : null);
  const queueSeq =
    existing && existing.runtimeApi === runtimeApi && existing.queueSeq !== null
      ? existing.queueSeq
      : ++nextQueueSeq;
  launches.set(key, {
    key,
    workspaceId,
    sessionId,
    runtimeApi,
    prompt: preservedPrompt,
    status: "queued",
    startedAt: existing?.startedAt ?? Date.now(),
    queuedAt: Date.now(),
    queueSeq,
    waitPaused,
    progressInfo: null,
    error,
    onHostChanged: onHostChanged ?? existing?.onHostChanged,
    onFirstPrompt: onFirstPrompt ?? existing?.onFirstPrompt,
  });
  notifyStore();
}

/**
 * If another conversation is already waiting in the FIFO queue, place this
 * session directly at the tail without firing a racing `continue` request or
 * jumping ahead of earlier queued conversations. Returns the shared quota error
 * when enqueued, or `null` if no queue exists yet.
 */
export function enqueueBehindExistingQueue(
  input: Omit<RegisterQueuedInput, "error" | "waitPaused">,
): unknown | null {
  const queue = getActiveQueue(input.runtimeApi);
  const key = launchKey(input.workspaceId, input.sessionId);
  const donor = queue.find((entry) => entry.key !== key);
  if (!donor) return null;
  registerQueuedBackgroundLaunch({
    ...input,
    error: donor.error,
    waitPaused: false,
  });
  return donor.error;
}

export function setBackgroundLaunchWaitPaused(workspaceId: string, sessionId: string, paused: boolean): void {
  const entry = launches.get(launchKey(workspaceId, sessionId));
  if (!entry || entry.status !== "queued" || entry.waitPaused === paused) return;
  entry.waitPaused = paused;
  notifyStore();
}

export function updateBackgroundLaunchPrompt(workspaceId: string, sessionId: string, prompt: string): void {
  const entry = launches.get(launchKey(workspaceId, sessionId));
  if (!entry || (entry.status !== "starting" && entry.status !== "queued")) return;
  entry.prompt = prompt;
  notifyStore();
}

export function updateQueuedBackgroundPrompt(workspaceId: string, sessionId: string, prompt: string): void {
  updateBackgroundLaunchPrompt(workspaceId, sessionId, prompt);
}

/**
 * Advance the strict FIFO queue by promoting at most the head-of-line entry
 * when:
 *   1. No other conversation is currently `starting` (serialized boot);
 *   2. Every freshly-booted conversation in post-boot `/prompt` handoff has
 *      been accounted for so it cannot be preempted before marking `busy`;
 *   3. A real free slot remains and `slotAvailableFor` confirms the head can run.
 */
export function advanceQueuedLaunches(
  overview: HostOverview,
  fetchedAt = Date.now(),
  options?: { skipLocalQueueDispatch?: boolean },
): void {
  if (hasAnyStartingBackgroundLaunch()) return;

  const liveHeldIds = new Set<string>();
  const liveBusyIds = new Set<string>();
  const liveRunningIds = new Set<string>();
  for (const host of overview.hosts) {
    if (host.holdsSlot) liveHeldIds.add(host.productSessionId);
    if (host.state === "running") {
      liveRunningIds.add(host.productSessionId);
      liveBusyIds.add(host.productSessionId);
    } else if (host.state === "starting") {
      liveBusyIds.add(host.productSessionId);
    }
  }
  let clearedHandoff = false;
  let uncountedHandoffs = 0;
  for (const [sid, until] of handingOff) {
    if (liveRunningIds.has(sid) || fetchedAt >= until) {
      if (clearHandingOff(sid)) clearedHandoff = true;
    } else if (!liveHeldIds.has(sid)) {
      uncountedHandoffs += 1;
    }
  }
  if (clearedHandoff) notifyStore();
  if (options?.skipLocalQueueDispatch || overview.queue !== undefined) return;

  const occupiedIds = new Set<string>(liveBusyIds);
  for (const sid of handingOff.keys()) occupiedIds.add(sid);
  const freeSlots = overview.limit - occupiedIds.size;
  const platformFreeSlots = overview.platform
    ? overview.platform.limit - (overview.platform.activeCount + uncountedHandoffs)
    : Infinity;
  if (Math.min(freeSlots, platformFreeSlots) <= 0) return;

  const head = getActiveQueue()[0];
  if (!head) return;
  if (head.queuedAt !== null && fetchedAt < head.queuedAt) return;
  if (!slotAvailableFor(overview, head.sessionId)) return;

  startBackgroundLaunch({
    workspaceId: head.workspaceId,
    sessionId: head.sessionId,
    prompt: head.prompt,
    attachments: head.attachments,
    runtimeApi: head.runtimeApi,
    onHostChanged: head.onHostChanged,
    onFirstPrompt: head.onFirstPrompt,
  });
}

export function cancelBackgroundPromptDispatch(productSessionId: string): void {
  let changed = false;
  const active = activePromptDispatches.get(productSessionId);
  if (active) {
    activePromptDispatches.delete(productSessionId);
    active.controller.abort();
    bootedPrompts.delete(active.opencodeSessionId);
    try {
      window.sessionStorage.removeItem(activeTurnKey(active.opencodeSessionId));
    } catch {
      /* ignore */
    }
    changed = true;
  }
  if (clearHandingOff(productSessionId)) changed = true;
  for (const [key, entry] of launches) {
    if (entry.sessionId === productSessionId && entry.status === "starting") {
      launches.delete(key);
      changed = true;
    }
  }
  if (changed) notifyStore();
}

export function clearBackgroundLaunch(workspaceId: string, sessionId: string): void {
  cancelBackgroundPromptDispatch(sessionId);
  const key = launchKey(workspaceId, sessionId);
  const clearedFailed = failedPrompts.delete(key);
  if (launches.delete(key) || clearedFailed) notifyStore();
}

/** Clear a sticky rejected launch so the user can return to read-only cold history (U66). */
export function clearRejectedBackgroundLaunch(workspaceId: string, sessionId: string): boolean {
  const key = launchKey(workspaceId, sessionId);
  const entry = launches.get(key);
  if (!entry || entry.status !== "rejected") return false;
  launches.delete(key);
  notifyStore();
  return true;
}

export function clearAllBackgroundLaunches(): void {
  for (const active of activePromptDispatches.values()) {
    active.controller.abort();
  }
  activePromptDispatches.clear();
  bootedPrompts.clear();
  failedPrompts.clear();
  clearAllHandingOff();
  pendingServerEnqueues.clear();
  nextQueueSeq = 0;
  if (launches.size === 0) return;
  launches.clear();
  notifyStore();
}

interface StartLaunchInput {
  workspaceId: string;
  sessionId: string;
  prompt: string | null;
  attachments?: ColdPromptAttachment[];
  runtimeApi: AgentRuntimeApi;
  serverQueueEnabled?: boolean;
  getOverview?: () => HostOverview | null;
  onHostChanged?: () => void | Promise<HostOverview | null>;
  onFirstPrompt?: (text: string, productSessionId: string) => void;
}

function quotaReasonFromError(error: unknown): QueueReason | undefined {
  if (error instanceof AgentRuntimeError && error.quota) {
    return error.quota.scope === "platform" ? "platform_capacity" : "user_quota";
  }
  return undefined;
}

function extractPromptFailureMessage(status: number | null, rawBody: string, err?: unknown): string {
  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody) as { error?: unknown; code?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim().slice(0, 200);
      if (typeof parsed.code === "string" && parsed.code.trim()) return parsed.code.trim().slice(0, 200);
    } catch {
      const trimmed = rawBody.trim();
      if (trimmed) return trimmed.slice(0, 200);
    }
  }
  if (status !== null) return `HTTP ${status}`;
  return err instanceof Error ? err.message : "Network error";
}

function dispatchPromptAfterBoot(
  workspaceId: string,
  info: AgentRuntimeInfo,
  productSessionId: string,
  prompt: string,
  runtimeApi: AgentRuntimeApi,
  callbacks: { onHostChanged?: () => void; onFirstPrompt?: (text: string, productSessionId: string) => void },
  attachments?: ColdPromptAttachment[],
): void {
  const initialOpencodeSessionId = info.opencodeSessionId;
  if (!initialOpencodeSessionId) return;
  const key = launchKey(workspaceId, productSessionId);
  const prior = activePromptDispatches.get(productSessionId);
  if (prior) {
    prior.controller.abort();
    activePromptDispatches.delete(productSessionId);
  }
  const controller = new AbortController();
  const dispatchState = { controller, opencodeSessionId: initialOpencodeSessionId };
  activePromptDispatches.set(productSessionId, dispatchState);

  const markBootTracking = (ocSessionId: string) => {
    const stamp = String(Date.now());
    bootedPrompts.set(ocSessionId, { text: prompt, time: Number(stamp) });
    setHandingOff(productSessionId);
    try {
      window.sessionStorage.setItem(activeTurnKey(ocSessionId), stamp);
    } catch {
      /* ignore */
    }
  };

  const clearBootTracking = (ocSessionId: string) => {
    bootedPrompts.delete(ocSessionId);
    try {
      window.sessionStorage.removeItem(activeTurnKey(ocSessionId));
    } catch {
      /* ignore */
    }
  };

  markBootTracking(initialOpencodeSessionId);

  const postPrompt = async (
    targetGatewayBaseUrl: string,
    targetOpencodeSessionId: string,
  ): Promise<
    { ok: true } | { ok: false; aborted?: boolean; transient: boolean; status: number | null; message: string }
  > => {
    const gatewayBase = `${targetGatewayBaseUrl.replace(/\/+$/, "")}/api`;
    try {
      const payload: Record<string, unknown> = { text: prompt };
      if (attachments && attachments.length > 0) {
        payload.files = attachments.map((a) => ({ uri: a.uri, mime: a.mime, name: a.name }));
      }
      const response = await fetch(`${gatewayBase}/session/${encodeURIComponent(targetOpencodeSessionId)}/prompt`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "x-innoscale-session": productSessionId,
        },
        credentials: "same-origin",
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      if (response.ok) return { ok: true };
      const rawBody = await response.text().catch(() => "");
      return {
        ok: false,
        transient: response.status === 502 || response.status === 503,
        status: response.status,
        message: extractPromptFailureMessage(response.status, rawBody),
      };
    } catch (error) {
      if (controller.signal.aborted) {
        return { ok: false, aborted: true, transient: false, status: null, message: "Aborted" };
      }
      return {
        ok: false,
        transient: true,
        status: null,
        message: extractPromptFailureMessage(null, "", error),
      };
    }
  };

  // Fire without awaiting: OpenCode's /prompt stream can stay open for the turn,
  // and the UI must switch straight into OpencodeChat as soon as the host is ready.
  // Refresh overview ~350ms after /prompt kicks off so HostCapsule immediately picks
  // up the new `running` state from Gateway markBusy without waiting for a long turn.
  const handoffTimer =
    typeof window !== "undefined"
      ? window.setTimeout(() => {
          if (!controller.signal.aborted) void callbacks.onHostChanged?.();
        }, 350)
      : null;
  void (async () => {
    let activeOpencodeSessionId = initialOpencodeSessionId;
    try {
      let outcome = await postPrompt(info.gatewayBaseUrl, initialOpencodeSessionId);
      if (handoffTimer !== null) window.clearTimeout(handoffTimer);
      if (controller.signal.aborted || (!outcome.ok && outcome.aborted)) {
        clearBootTracking(activeOpencodeSessionId);
        clearHandingOff(productSessionId);
        return;
      }
      if (!outcome.ok && outcome.transient) {
        await new Promise((resolve) => setTimeout(resolve, PROMPT_RETRY_DELAY_MS));
        if (controller.signal.aborted) {
          clearBootTracking(activeOpencodeSessionId);
          clearHandingOff(productSessionId);
          return;
        }
        outcome = await postPrompt(info.gatewayBaseUrl, initialOpencodeSessionId);
      }
      if (controller.signal.aborted || (!outcome.ok && outcome.aborted)) {
        clearBootTracking(activeOpencodeSessionId);
        clearHandingOff(productSessionId);
        return;
      }
      if (!outcome.ok && (outcome.status === 410 || outcome.status === 502 || outcome.status === null)) {
        try {
          const recovered = await runtimeApi.continue(workspaceId, productSessionId);
          if (controller.signal.aborted) {
            clearBootTracking(activeOpencodeSessionId);
            clearHandingOff(productSessionId);
            return;
          }
          if (recovered?.state === "ready" && recovered.opencodeSessionId) {
            clearBootTracking(activeOpencodeSessionId);
            activeOpencodeSessionId = recovered.opencodeSessionId;
            dispatchState.opencodeSessionId = activeOpencodeSessionId;
            markBootTracking(activeOpencodeSessionId);
            notifyStore();
            notifySession(key, { type: "settled", info: recovered });
            outcome = await postPrompt(recovered.gatewayBaseUrl, activeOpencodeSessionId);
          }
        } catch {
          // Keep the original prompt failure and fall through to draft recovery.
        }
      }
      if (controller.signal.aborted || (!outcome.ok && outcome.aborted)) {
        clearBootTracking(activeOpencodeSessionId);
        clearHandingOff(productSessionId);
        return;
      }
      if (outcome.ok) {
        callbacks.onFirstPrompt?.(prompt, productSessionId);
        callbacks.onHostChanged?.();
        return;
      }
      clearBootTracking(activeOpencodeSessionId);
      clearHandingOff(productSessionId);
      failedPrompts.set(key, {
        prompt,
        attachments,
        status: outcome.status,
        message: outcome.message,
        time: Date.now(),
      });
      notifyStore();
      notifySession(key, {
        type: "prompt_failed",
        prompt,
        attachments,
        status: outcome.status,
        message: outcome.message,
      });
      callbacks.onHostChanged?.();
    } finally {
      if (handoffTimer !== null) window.clearTimeout(handoffTimer);
      if (activePromptDispatches.get(productSessionId) === dispatchState) {
        activePromptDispatches.delete(productSessionId);
      }
    }
  })();
  // Gateway's markBusy runs right before forwarding; refresh overview shortly
  // after so the rail flips smoothly from starting (amber) to running (blue).
  if (typeof window !== "undefined") {
    window.setTimeout(() => {
      if (!controller.signal.aborted) callbacks.onHostChanged?.();
    }, 600);
  }
}

/**
 * Start (or reuse) a background `continue` for `workspaceId:sessionId`.
 * Runs to completion regardless of whether the React view stays mounted.
 */
export function startBackgroundLaunch({
  workspaceId,
  sessionId,
  prompt,
  attachments,
  runtimeApi,
  serverQueueEnabled = false,
  getOverview,
  onHostChanged,
  onFirstPrompt,
}: StartLaunchInput): BackgroundLaunch {
  const key = launchKey(workspaceId, sessionId);
  failedPrompts.delete(key);
  const existing = launches.get(key);
  if (existing && existing.runtimeApi === runtimeApi && existing.status === "starting") {
    if (prompt && !existing.prompt) existing.prompt = prompt;
    if (attachments?.length) {
      existing.attachments = [...(existing.attachments ?? []), ...attachments].slice(0, 5);
    }
    if (onHostChanged) existing.onHostChanged = onHostChanged;
    if (onFirstPrompt) existing.onFirstPrompt = onFirstPrompt;
    return existing;
  }

  clearHandingOff(sessionId);
  const resolvedPrompt = prompt ?? (existing && existing.runtimeApi === runtimeApi ? existing.prompt : null);
  const resolvedAttachments = attachments?.length
    ? attachments
    : existing && existing.runtimeApi === runtimeApi
      ? existing.attachments
      : undefined;
  const preservedSeq = existing && existing.runtimeApi === runtimeApi ? existing.queueSeq : null;
  const hostChangedCb = onHostChanged ?? existing?.onHostChanged;
  const firstPromptCb = onFirstPrompt ?? existing?.onFirstPrompt;

  const entry: BackgroundLaunch = {
    key,
    workspaceId,
    sessionId,
    runtimeApi,
    prompt: resolvedPrompt,
    attachments: resolvedAttachments,
    status: "starting",
    startedAt: Date.now(),
    queuedAt: null,
    queueSeq: preservedSeq,
    waitPaused: false,
    progressInfo: null,
    error: null,
    onHostChanged: hostChangedCb,
    onFirstPrompt: firstPromptCb,
  };
  launches.set(key, entry);
  notifyStore();
  notifySession(key, { type: "starting", startedAt: entry.startedAt });
  hostChangedCb?.();

  void runtimeApi
    .continue(workspaceId, sessionId, {
      onProgress: (info) => {
        if (launches.get(key) !== entry) return;
        entry.progressInfo = info;
        notifySession(key, { type: "progress", info });
      },
    })
    .then(
      (info) => {
        if (launches.get(key) !== entry) return;
        const pending = entry.prompt?.trim();
        const pendingAttachments = entry.attachments;
        launches.delete(key);
        const hasPayload = Boolean(pending || (pendingAttachments && pendingAttachments.length > 0));
        const dispatching = Boolean(hasPayload && info.state === "ready" && info.opencodeSessionId);
        if (dispatching) {
          dispatchPromptAfterBoot(
            workspaceId,
            info,
            sessionId,
            pending || "请分析这张图片",
            runtimeApi,
            {
              onHostChanged: entry.onHostChanged,
              onFirstPrompt: entry.onFirstPrompt,
            },
            pendingAttachments,
          );
        }
        notifyStore();
        notifySession(key, { type: "settled", info });
        // Skip an immediate overview fetch when handing off to `/prompt`, because
        // Broker just transitioned `creating -> bound` and `markBusy` lands moments later;
        // `dispatchPromptAfterBoot` refreshes after Gateway `markBusy` runs.
        if (!dispatching) entry.onHostChanged?.();
      },
      (error: unknown) => {
        if (launches.get(key) !== entry) return;
        if (classifyRuntimeError(error) === "quota_exceeded") {
          entry.status = "queued";
          entry.queuedAt = Date.now();
          entry.queueSeq = entry.queueSeq ?? ++nextQueueSeq;
          entry.waitPaused = false;
          entry.error = error;
          notifyStore();
          notifySession(key, { type: "rejected", error });
          if (serverQueueEnabled) {
            const reason = quotaReasonFromError(error) ?? queueReasonFor(getOverview?.() ?? null, sessionId);
            const sentPrompt = entry.prompt?.trim() ?? "";
            const enqueue = enqueueSandboxQueue({
              workspaceId,
              productSessionId: sessionId,
              prompt: entry.prompt,
              reason,
            });
            pendingServerEnqueues.set(sessionId, enqueue);
            void enqueue.then(
              (item) => {
                if (!item) {
                  pendingServerEnqueues.delete(sessionId);
                  void entry.onHostChanged?.();
                  return;
                }
                if (launches.get(key) !== entry) {
                  pendingServerEnqueues.delete(sessionId);
                  return;
                }
                const finishServerEnqueue = async () => {
                  let synced = sentPrompt;
                  let refreshedOnce = false;
                  while (true) {
                    if (launches.get(key) !== entry) {
                      pendingServerEnqueues.delete(sessionId);
                      return;
                    }
                    const current = entry.prompt?.trim() ?? "";
                    if (current && current !== synced) {
                      const updated = await updateSandboxQueuePrompt(sessionId, current, "replace").catch(() => null);
                      if (updated?.prompt !== current) {
                        // A response can be lost after the server committed the PATCH.
                        // Read back before restoring text, and never replay a possibly dispatched turn.
                        const overview = await Promise.resolve(entry.onHostChanged?.()).catch(() => null);
                        if (entry.waitPaused || launches.get(key) !== entry) continue;
                        const confirmed = overview?.queue?.find((q) => q.productSessionId === sessionId)?.prompt;
                        if (confirmed !== current) {
                          const latest = entry.prompt?.trim() ?? current;
                          const prompt = synced && latest.startsWith(synced + "\n")
                            ? latest.slice(synced.length + 1)
                            : latest;
                          const failure = { prompt, status: null, message: QUEUE_UPDATE_UNCONFIRMED };
                          failedPrompts.set(key, { ...failure, time: Date.now() });
                          notifySession(key, { type: "prompt_failed", ...failure });
                          return;
                        }
                      }
                      synced = current;
                      refreshedOnce = false;
                      continue;
                    }
                    if (!refreshedOnce) {
                      refreshedOnce = true;
                      await Promise.resolve(entry.onHostChanged?.());
                      continue;
                    }
                    break;
                  }
                };
                void finishServerEnqueue().finally(() => {
                  pendingServerEnqueues.delete(sessionId);
                  if (launches.get(key) === entry) {
                    launches.delete(key);
                    notifyStore();
                  }
                });
              },
              (enqueueError: unknown) => {
                pendingServerEnqueues.delete(sessionId);
                const status =
                  typeof (enqueueError as { status?: unknown })?.status === "number"
                    ? (enqueueError as { status: number }).status
                    : null;
                if (status === 404 || status === 501) {
                  void entry.onHostChanged?.();
                  return;
                }
                if (launches.get(key) !== entry) return;
                entry.status = "rejected";
                entry.error = enqueueError;
                notifyStore();
                notifySession(key, { type: "rejected", error: enqueueError });
                void entry.onHostChanged?.();
              },
            );
            return;
          }
          void entry.onHostChanged?.();
          return;
        }
        entry.status = "rejected";
        entry.error = error;
        notifyStore();
        notifySession(key, { type: "rejected", error });
        void entry.onHostChanged?.();
      },
    );

  return entry;
}
