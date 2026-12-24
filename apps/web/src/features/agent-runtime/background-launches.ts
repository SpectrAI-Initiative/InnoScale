import { classifyRuntimeError, type AgentRuntimeApi, type AgentRuntimeInfo } from "@/api/opencode-runtime";
import { slotAvailableFor, type HostOverview } from "@/api/sandbox-hosts";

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
export interface BackgroundLaunch {
  key: string;
  workspaceId: string;
  sessionId: string;
  runtimeApi: AgentRuntimeApi;
  prompt: string | null;
  status: "starting" | "queued" | "rejected";
  startedAt: number;
  queuedAt: number | null;
  queueSeq: number | null;
  waitPaused: boolean;
  progressInfo: AgentRuntimeInfo | null;
  error: unknown;
  onHostChanged?: () => void;
  onFirstPrompt?: (text: string, productSessionId: string) => void;
}

export type BackgroundLaunchEvent =
  | { type: "starting"; startedAt: number }
  | { type: "progress"; info: AgentRuntimeInfo }
  | { type: "settled"; info: AgentRuntimeInfo }
  | { type: "rejected"; error: unknown };

type StoreListener = () => void;
type SessionListener = (event: BackgroundLaunchEvent) => void;

const launches = new Map<string, BackgroundLaunch>();
const bootedPrompts = new Map<string, { text: string; time: number }>();
const HANDOFF_GRACE_MS = 5_000;
const handingOff = new Map<string, number>();
const handingOffTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
const sessionListeners = new Map<string, Set<SessionListener>>();
let storeEpoch = 0;
let nextQueueSeq = 0;

/**
 * Remember the just-dispatched initial prompt for an OpenCode session so
 * `OpencodeChat` can render it immediately on mount instead of flashing an
 * empty-hero / loading card while `/message` & `/prompt` settle.
 */
export function getBootedPrompt(opencodeSessionId: string): { text: string; time: number } | null {
  const entry = bootedPrompts.get(opencodeSessionId);
  if (!entry) return null;
  if (Date.now() - entry.time > 60_000) {
    bootedPrompts.delete(opencodeSessionId);
    return null;
  }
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

/** True while any session is starting or actively waiting in the queue. */
export function hasActiveBackgroundLaunches(): boolean {
  for (const entry of launches.values()) {
    if (entry.status === "starting" || (entry.status === "queued" && !entry.waitPaused)) return true;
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
export function advanceQueuedLaunches(overview: HostOverview, fetchedAt = Date.now()): void {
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
    runtimeApi: head.runtimeApi,
    onHostChanged: head.onHostChanged,
    onFirstPrompt: head.onFirstPrompt,
  });
}

export function clearBackgroundLaunch(workspaceId: string, sessionId: string): void {
  const clearedHandoff = clearHandingOff(sessionId);
  const key = launchKey(workspaceId, sessionId);
  if (launches.delete(key) || clearedHandoff) notifyStore();
}

export function clearAllBackgroundLaunches(): void {
  bootedPrompts.clear();
  clearAllHandingOff();
  nextQueueSeq = 0;
  if (launches.size === 0) return;
  launches.clear();
  notifyStore();
}

interface StartLaunchInput {
  workspaceId: string;
  sessionId: string;
  prompt: string | null;
  runtimeApi: AgentRuntimeApi;
  onHostChanged?: () => void;
  onFirstPrompt?: (text: string, productSessionId: string) => void;
}

function dispatchPromptAfterBoot(
  info: AgentRuntimeInfo,
  productSessionId: string,
  prompt: string,
  callbacks: { onHostChanged?: () => void; onFirstPrompt?: (text: string, productSessionId: string) => void },
): void {
  const opencodeSessionId = info.opencodeSessionId;
  if (!opencodeSessionId) return;
  const gatewayBase = `${info.gatewayBaseUrl.replace(/\/+$/, "")}/api`;
  const stamp = String(Date.now());
  bootedPrompts.set(opencodeSessionId, { text: prompt, time: Number(stamp) });
  setHandingOff(productSessionId);
  try {
    window.sessionStorage.setItem(activeTurnKey(opencodeSessionId), stamp);
  } catch {
    /* ignore */
  }
  // Fire without awaiting: OpenCode's /prompt stream can stay open for the turn,
  // and the UI must switch straight into OpencodeChat as soon as the host is ready.
  void fetch(`${gatewayBase}/session/${encodeURIComponent(opencodeSessionId)}/prompt`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-innoscale-session": productSessionId,
    },
    credentials: "same-origin",
    body: JSON.stringify({ text: prompt }),
  })
    .then(
      (response) => {
        if (response.ok) {
          callbacks.onFirstPrompt?.(prompt, productSessionId);
          callbacks.onHostChanged?.();
          return;
        }
        bootedPrompts.delete(opencodeSessionId);
        if (clearHandingOff(productSessionId)) notifyStore();
        try {
          window.sessionStorage.removeItem(activeTurnKey(opencodeSessionId));
        } catch {
          /* ignore */
        }
      },
      () => {
        bootedPrompts.delete(opencodeSessionId);
        if (clearHandingOff(productSessionId)) notifyStore();
        try {
          window.sessionStorage.removeItem(activeTurnKey(opencodeSessionId));
        } catch {
          /* ignore */
        }
      },
    );
  // Gateway's markBusy runs right before forwarding; refresh overview shortly
  // after so the rail flips smoothly from starting (amber) to running (blue).
  if (typeof window !== "undefined") {
    window.setTimeout(() => callbacks.onHostChanged?.(), 600);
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
  runtimeApi,
  onHostChanged,
  onFirstPrompt,
}: StartLaunchInput): BackgroundLaunch {
  const key = launchKey(workspaceId, sessionId);
  const existing = launches.get(key);
  if (existing && existing.runtimeApi === runtimeApi && existing.status === "starting") {
    if (prompt && !existing.prompt) existing.prompt = prompt;
    if (onHostChanged) existing.onHostChanged = onHostChanged;
    if (onFirstPrompt) existing.onFirstPrompt = onFirstPrompt;
    return existing;
  }

  clearHandingOff(sessionId);
  const resolvedPrompt = prompt ?? (existing && existing.runtimeApi === runtimeApi ? existing.prompt : null);
  const preservedSeq = existing && existing.runtimeApi === runtimeApi ? existing.queueSeq : null;
  const hostChangedCb = onHostChanged ?? existing?.onHostChanged;
  const firstPromptCb = onFirstPrompt ?? existing?.onFirstPrompt;

  const entry: BackgroundLaunch = {
    key,
    workspaceId,
    sessionId,
    runtimeApi,
    prompt: resolvedPrompt,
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
        launches.delete(key);
        const dispatching = Boolean(pending && info.state === "ready" && info.opencodeSessionId);
        if (dispatching) {
          dispatchPromptAfterBoot(info, sessionId, pending!, {
            onHostChanged: entry.onHostChanged,
            onFirstPrompt: entry.onFirstPrompt,
          });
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
        } else {
          entry.status = "rejected";
        }
        entry.error = error;
        notifyStore();
        notifySession(key, { type: "rejected", error });
        entry.onHostChanged?.();
      },
    );

  return entry;
}
