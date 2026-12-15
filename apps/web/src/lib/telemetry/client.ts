import type { UiButtonActionId, UiZone } from "./actions";
import { getTelemetryContext, normalizeRoutePattern } from "./context";

export const TELEMETRY_ENDPOINT = "/api/telemetry/events";
export const FLUSH_BATCH_SIZE = 15;
export const FLUSH_INTERVAL_MS = 5_000;
export const MAX_QUEUE_SIZE = 200;
export const MAX_REQUEST_EVENTS = 50;
export const MAX_REQUEST_BYTES = 48 * 1024;
export const DEDUP_WINDOW_MS = 300;
export const MAX_LABEL_CHARS = 64;
export const MAX_TARGET_VALUE_CHARS = 128;

const TAB_ID_STORAGE_KEY = "innoscale:telemetry-tab-id";

export interface UiTelemetryEventItem {
  eventId: string;
  eventType: "ui.button.clicked";
  clientTimeMs: number;
  uiSeq: number;
  actionId: UiButtonActionId;
  context: {
    routePattern: string;
    shellView?: string;
    uiZone: UiZone;
    workspaceId?: string;
    productSessionId?: string;
    opencodeSessionId?: string;
    runtimePin?: string;
  };
  target?: {
    label?: string;
    targetId?: string;
    fromValue?: string;
    toValue?: string;
  };
  flushReason?: string;
}

export interface TrackButtonClickOptions {
  uiZone: UiZone;
  label?: string;
  targetId?: string;
  fromValue?: string;
  toValue?: string;
}

export interface FlushNowOptions {
  reason?: string;
  timeoutMs?: number;
}

export interface TelemetryClientOptions {
  endpoint?: string;
  fetchImpl?: typeof fetch;
  sendBeaconImpl?: (url: string, data: BodyInit) => boolean;
  now?: () => number;
  getPathname?: () => string;
  randomId?: () => string;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  flushBatchSize?: number;
  flushIntervalMs?: number;
  maxQueueSize?: number;
  maxRequestEvents?: number;
  maxRequestBytes?: number;
  dedupWindowMs?: number;
  retryDelayMs?: number;
}

export interface TelemetryClient {
  trackButtonClick(actionId: UiButtonActionId, options: TrackButtonClickOptions): boolean;
  flushNow(options?: FlushNowOptions): Promise<void>;
  flushBeacon(reason?: string): void;
  getQueueSize(): number;
  reset(): void;
}

const textEncoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function defaultRandomId(prefix: string): string {
  const uuid =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${uuid}`;
}

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function resolveTabSessionId(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  randomId: () => string,
): string {
  if (storage) {
    try {
      const existing = storage.getItem(TAB_ID_STORAGE_KEY);
      if (existing) return existing;
      const created = randomId();
      storage.setItem(TAB_ID_STORAGE_KEY, created);
      return created;
    } catch {
      // Ignore storage access errors in private browsing mode.
    }
  }
  return randomId();
}

function normalizeBoundedText(raw: string | undefined, maxChars: number): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

function normalizeLabel(raw: string | undefined): string | undefined {
  return normalizeBoundedText(raw, MAX_LABEL_CHARS);
}

function normalizeTargetValue(raw: string | undefined): string | undefined {
  return normalizeBoundedText(raw, MAX_TARGET_VALUE_CHARS);
}

export function createTelemetryClient(options: TelemetryClientOptions = {}): TelemetryClient {
  const endpoint = options.endpoint ?? TELEMETRY_ENDPOINT;
  const now = options.now ?? (() => Date.now());
  const getPathname =
    options.getPathname ??
    (() => (typeof window !== "undefined" ? window.location.pathname : "/"));
  const randomId = options.randomId ?? (() => defaultRandomId("ui"));
  const flushBatchSize = Math.max(1, options.flushBatchSize ?? FLUSH_BATCH_SIZE);
  const flushIntervalMs = Math.max(10, options.flushIntervalMs ?? FLUSH_INTERVAL_MS);
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? MAX_QUEUE_SIZE);
  const maxRequestEvents = Math.max(1, options.maxRequestEvents ?? MAX_REQUEST_EVENTS);
  const maxRequestBytes = Math.max(1024, options.maxRequestBytes ?? MAX_REQUEST_BYTES);
  const dedupWindowMs = Math.max(0, options.dedupWindowMs ?? DEDUP_WINDOW_MS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1_000);

  let clientSessionId: string | null = null;
  let seq = 0;
  let queue: UiTelemetryEventItem[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const lastClickedAt = new Map<string, number>();

  const ensureClientSessionId = (): string => {
    if (!clientSessionId) {
      const storage = options.storage === undefined ? defaultStorage() : options.storage;
      clientSessionId = resolveTabSessionId(storage, () => randomId().replace(/^ui_/, "tab_"));
    }
    return clientSessionId;
  };

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const armTimer = () => {
    if (timer !== null || queue.length === 0) return;
    timer = setTimeout(() => {
      timer = null;
      void flushInternal({ reason: "timer", allowRetry: true });
    }, flushIntervalMs);
  };

  const resolveFetch = (): typeof fetch | null => {
    if (options.fetchImpl) return options.fetchImpl;
    return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
  };

  const resolveBeacon = (): ((url: string, data: BodyInit) => boolean) | null => {
    if (options.sendBeaconImpl) return options.sendBeaconImpl;
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      return (url, data) => navigator.sendBeacon(url, data);
    }
    return null;
  };

  const buildBodies = (events: UiTelemetryEventItem[], reason?: string): string[] => {
    const tabId = ensureClientSessionId();
    const sentAtMs = Math.trunc(now());
    const stamped = reason
      ? events.map((event) => ({ ...event, flushReason: reason }))
      : events;

    const bodies: string[] = [];
    let current: UiTelemetryEventItem[] = [];

    const serialize = (items: UiTelemetryEventItem[]) =>
      JSON.stringify({
        schemaVersion: "1",
        clientSessionId: tabId,
        sentAtMs,
        events: items,
      });

    for (const item of stamped) {
      const candidate = [...current, item];
      const serialized = serialize(candidate);
      if (
        current.length > 0 &&
        (candidate.length > maxRequestEvents || utf8Bytes(serialized) > maxRequestBytes)
      ) {
        bodies.push(serialize(current));
        current = [item];
      } else {
        current = candidate;
      }
    }

    if (current.length > 0) {
      bodies.push(serialize(current));
    }
    return bodies;
  };

  const sendViaFetch = async (body: string, allowRetry: boolean): Promise<void> => {
    const fetchFn = resolveFetch();
    if (!fetchFn) return;

    const postOnce = async (): Promise<"ok" | "drop" | "retry"> => {
      try {
        const res = await fetchFn(endpoint, {
          method: "POST",
          credentials: "include",
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body,
        });
        if (res.ok || res.status === 204) return "ok";
        if (res.status >= 500) return "retry";
        return "drop";
      } catch {
        return "retry";
      }
    };

    const first = await postOnce();
    if (first === "retry" && allowRetry) {
      if (retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
      await postOnce();
    }
  };

  const flushInternal = async (cfg: {
    reason?: string;
    allowRetry: boolean;
    timeoutMs?: number;
  }): Promise<void> => {
    if (queue.length === 0) return;
    const drained = queue.splice(0);
    clearTimer();

    const bodies = buildBodies(drained, cfg.reason);
    const work = Promise.all(bodies.map((body) => sendViaFetch(body, cfg.allowRetry))).then(
      () => undefined,
      () => undefined,
    );

    if (cfg.timeoutMs && cfg.timeoutMs > 0) {
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, cfg.timeoutMs);
      });
      try {
        await Promise.race([work, timeoutPromise]);
      } finally {
        if (timeoutHandle !== null) clearTimeout(timeoutHandle);
      }
      return;
    }

    await work;
  };

  return {
    trackButtonClick(actionId, trackOptions): boolean {
      const t = Math.trunc(now());
      const dedupKey = `${actionId}:${trackOptions.targetId ?? ""}`;
      const prev = lastClickedAt.get(dedupKey);
      if (prev !== undefined && t - prev < dedupWindowMs) {
        return false;
      }
      lastClickedAt.set(dedupKey, t);
      if (lastClickedAt.size > 200) {
        for (const [k, ts] of lastClickedAt) {
          if (t - ts >= dedupWindowMs) lastClickedAt.delete(k);
        }
      }

      seq += 1;
      const ctx = getTelemetryContext();
      const label = normalizeLabel(trackOptions.label);
      const targetId = trackOptions.targetId?.trim() || undefined;
      const fromValue = normalizeTargetValue(trackOptions.fromValue);
      const toValue = normalizeTargetValue(trackOptions.toValue);

      const event: UiTelemetryEventItem = {
        eventId: randomId(),
        eventType: "ui.button.clicked",
        clientTimeMs: t,
        uiSeq: seq,
        actionId,
        context: {
          routePattern: normalizeRoutePattern(getPathname()),
          uiZone: trackOptions.uiZone,
          ...(ctx.shellView ? { shellView: ctx.shellView } : {}),
          ...(ctx.workspaceId ? { workspaceId: ctx.workspaceId } : {}),
          ...(ctx.productSessionId ? { productSessionId: ctx.productSessionId } : {}),
          ...(ctx.opencodeSessionId ? { opencodeSessionId: ctx.opencodeSessionId } : {}),
          ...(ctx.runtimePin ? { runtimePin: ctx.runtimePin } : {}),
        },
        ...(label || targetId || fromValue || toValue
          ? {
              target: {
                ...(label ? { label } : {}),
                ...(targetId ? { targetId } : {}),
                ...(fromValue ? { fromValue } : {}),
                ...(toValue ? { toValue } : {}),
              },
            }
          : {}),
      };

      if (queue.length >= maxQueueSize) {
        queue.shift();
      }
      queue.push(event);

      if (queue.length >= flushBatchSize) {
        void flushInternal({ reason: "batch_full", allowRetry: true });
      } else {
        armTimer();
      }
      return true;
    },

    flushNow(flushOptions = {}): Promise<void> {
      if (queue.length === 0) return Promise.resolve();
      return flushInternal({
        reason: flushOptions.reason ?? "manual",
        allowRetry: false,
        timeoutMs: flushOptions.timeoutMs,
      });
    },

    flushBeacon(reason = "page_hide"): void {
      if (queue.length === 0) return;
      const drained = queue.splice(0);
      clearTimer();

      const bodies = buildBodies(drained, reason);
      const sendBeacon = resolveBeacon();

      for (const body of bodies) {
        let sent = false;
        if (sendBeacon) {
          try {
            const payload =
              typeof Blob !== "undefined"
                ? new Blob([body], { type: "application/json" })
                : body;
            sent = sendBeacon(endpoint, payload);
          } catch {
            sent = false;
          }
        }
        if (!sent) {
          void sendViaFetch(body, false);
        }
      }
    },

    getQueueSize(): number {
      return queue.length;
    },

    reset(): void {
      clearTimer();
      queue = [];
      seq = 0;
      clientSessionId = null;
      lastClickedAt.clear();
    },
  };
}

const defaultClient = createTelemetryClient();

export function trackButtonClick(actionId: UiButtonActionId, options: TrackButtonClickOptions): boolean {
  return defaultClient.trackButtonClick(actionId, options);
}

export function flushTelemetryNow(options?: FlushNowOptions): Promise<void> {
  return defaultClient.flushNow(options);
}

export function flushTelemetryBeacon(reason?: string): void {
  defaultClient.flushBeacon(reason);
}

export function resetTelemetryClientForTests(): void {
  defaultClient.reset();
}
