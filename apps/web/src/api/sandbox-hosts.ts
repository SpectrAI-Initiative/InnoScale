import { apiRequest } from "./http";

/**
 * contract(xinping-liu): the user's hosts ("主机") as the product shows them.
 * One host per conversation; the control plane maps the Broker's machine
 * states onto these five. See apps/api/src/broker/host-state.ts.
 *
 *   starting  启动中  creating            占名额
 *   running   运行中  busy (a turn runs)  占名额，不会被挤掉
 *   idle      待命中  bound (between turns) 占名额，开新任务时会被自动休眠
 *   pausing   休眠中  bound/busy pausing  不占名额（过渡态）
 *   releasing 释放中  live releasing      不占名额（过渡态）
 *   sleeping  已休眠  paused              不占名额，发消息即唤醒
 *   none      已归档  no live host        不占名额，发消息即重新启动
 */
export type HostState = "starting" | "running" | "idle" | "pausing" | "releasing" | "sleeping" | "none";

export interface HostView {
  productSessionId: string;
  workspaceId: string;
  state: HostState;
  lastActiveAt: string | null;
  readyAt: string | null;
  holdsSlot: boolean;
  name?: string;
}

export type QueueReason = "user_quota" | "platform_capacity";

export interface QueuedHostView {
  queueId?: string;
  cancellable?: boolean;
  productSessionId: string;
  workspaceId: string;
  status: "queued" | "dispatching";
  reason: QueueReason;
  prompt: string | null;
  userPosition: number;
  userTotal: number;
  aheadCount: number;
  createdAt: string;
  name?: string;
}

export interface HostOverview {
  limit: number;
  activeCount: number;
  hosts: HostView[];
  remoteHosts?: (HostView & { environment: string })[];
  /** Platform-wide active count and cap (aggregate numbers only). */
  platform?: { limit: number; activeCount: number; idleCount?: number };
  /** Server-authoritative FIFO queue items for the signed-in user. */
  queue?: QueuedHostView[];
  /** Monotonic server snapshot version emitted with SSE pushes and polls. */
  version?: number;
}

const HOST_STATES: readonly HostState[] = ["starting", "running", "idle", "pausing", "releasing", "sleeping", "none"];

export function parseHostState(value: unknown): HostState | null {
  return HOST_STATES.find((state) => state === value) ?? null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseQueuedHostView(value: unknown): QueuedHostView | null {
  const entry = (typeof value === "object" && value !== null ? value : null) as Record<string, unknown> | null;
  if (!entry) return null;
  const productSessionId = text(entry.productSessionId);
  const status = entry.status === "queued" || entry.status === "dispatching" ? entry.status : null;
  if (!productSessionId || !status) return null;
  const reason: QueueReason = entry.reason === "platform_capacity" ? "platform_capacity" : "user_quota";
  return {
    ...(text(entry.queueId) ? { queueId: text(entry.queueId)! } : {}),
    ...(typeof entry.cancellable === "boolean" ? { cancellable: entry.cancellable } : {}),
    productSessionId,
    workspaceId: text(entry.workspaceId) ?? "",
    status,
    reason,
    prompt: typeof entry.prompt === "string" && entry.prompt.length > 0 ? entry.prompt : null,
    userPosition: typeof entry.userPosition === "number" ? entry.userPosition : 1,
    userTotal: typeof entry.userTotal === "number" ? entry.userTotal : 1,
    aheadCount: typeof entry.aheadCount === "number" ? entry.aheadCount : 0,
    createdAt: text(entry.createdAt) ?? new Date(0).toISOString(),
    ...(text(entry.name) ? { name: text(entry.name)! } : {}),
  };
}

export function parseHostOverview(value: unknown): HostOverview {
  const body = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const hosts = Array.isArray(body.hosts) ? body.hosts : [];
  const remoteHosts: NonNullable<HostOverview["remoteHosts"]> = [];
  const parsed: HostView[] = [];
  function addHost(item: unknown, remote: boolean) {
    const entry = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const productSessionId = text(entry.productSessionId);
    const state = parseHostState(entry.state);
    if (!productSessionId || !state) return;
    const host: HostView = {
      productSessionId,
      workspaceId: text(entry.workspaceId) ?? "",
      state,
      lastActiveAt: text(entry.lastActiveAt),
      readyAt: text(entry.readyAt),
      holdsSlot:
        typeof entry.holdsSlot === "boolean"
          ? entry.holdsSlot
          : state === "starting" || state === "running" || state === "idle",
      ...(text(entry.name) ? { name: text(entry.name)! } : {}),
    };
    if (!remote) parsed.push(host);
    else if (host.holdsSlot && text(entry.environment)) {
      remoteHosts.push({ ...host, environment: text(entry.environment)! });
    }
  }
  for (const item of hosts) addHost(item, false);
  if (Array.isArray(body.remoteHosts)) {
    for (const item of body.remoteHosts) addHost(item, true);
  }
  const limit = typeof body.limit === "number" && body.limit > 0 ? body.limit : 2;
  const activeCount = typeof body.activeCount === "number" ? body.activeCount : remoteHosts.length + parsed.filter((h) => h.holdsSlot).length;
  const rawPlatform = (typeof body.platform === "object" && body.platform !== null ? body.platform : null) as Record<string, unknown> | null;
  const platform =
    rawPlatform && typeof rawPlatform.limit === "number" && rawPlatform.limit > 0
      ? {
          limit: rawPlatform.limit,
          activeCount: typeof rawPlatform.activeCount === "number" ? rawPlatform.activeCount : rawPlatform.limit,
          ...(typeof rawPlatform.idleCount === "number" ? { idleCount: rawPlatform.idleCount } : {}),
        }
      : undefined;
  const queue = Array.isArray(body.queue)
    ? body.queue.map(parseQueuedHostView).filter((item): item is QueuedHostView => item !== null)
    : undefined;
  const version = typeof body.version === "number" && Number.isFinite(body.version) ? body.version : undefined;
  return {
    limit,
    activeCount,
    hosts: parsed,
    ...(remoteHosts.length ? { remoteHosts } : {}),
    ...(platform ? { platform } : {}),
    ...(queue !== undefined ? { queue } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}

export async function fetchHostOverview(signal?: AbortSignal): Promise<HostOverview> {
  return parseHostOverview(await apiRequest<unknown>("/api/sandbox/overview", { signal, timeoutMs: 15_000 }));
}

export async function enqueueSandboxQueue(input: {
  workspaceId: string;
  productSessionId: string;
  prompt?: string | null;
  reason?: QueueReason;
}): Promise<QueuedHostView | null> {
  const res = await apiRequest<unknown>("/api/sandbox/queue", {
    method: "POST",
    body: {
      workspaceId: input.workspaceId,
      sessionId: input.productSessionId,
      ...(input.prompt ? { prompt: input.prompt } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    },
  });
  const obj = (typeof res === "object" && res !== null ? res : null) as Record<string, unknown> | null;
  return parseQueuedHostView(obj?.item ?? null);
}

export async function updateSandboxQueuePrompt(
  productSessionId: string,
  prompt: string,
  mode: "append" | "replace" = "replace",
): Promise<QueuedHostView | null> {
  const res = await apiRequest<unknown>(`/api/sandbox/queue/${encodeURIComponent(productSessionId)}`, {
    method: "PATCH",
    body: { prompt, mode },
  });
  const obj = (typeof res === "object" && res !== null ? res : null) as Record<string, unknown> | null;
  return parseQueuedHostView(obj?.item ?? null);
}

export async function cancelSandboxQueue(
  productSessionId: string,
  queueId?: string,
): Promise<{ ok: boolean; cancelled?: boolean; prompt?: string | null }> {
  const res = await apiRequest<unknown>(`/api/sandbox/queue/${encodeURIComponent(productSessionId)}${queueId ? "?queueId=" + encodeURIComponent(queueId) : ""}`, {
    method: "DELETE",
  });
  const obj = (typeof res === "object" && res !== null ? res : null) as Record<string, unknown> | null;
  return {
    ok: true,
    cancelled: obj?.cancelled === true,
    prompt: typeof obj?.prompt === "string" ? obj.prompt : null,
  };
}

/** Infer whether a queued session is waiting on user quota or platform capacity from overview. */
export function queueReasonFor(overview: HostOverview | null, forSessionId?: string): QueueReason {
  if (!overview) return "user_quota";
  const ownHasIdle = overview.hosts.some(
    (host) => host.state === "idle" && host.productSessionId !== forSessionId,
  );
  if (
    overview.platform &&
    overview.platform.activeCount >= overview.platform.limit &&
    !ownHasIdle &&
    (overview.platform.idleCount ?? 0) <= 0
  ) {
    return "platform_capacity";
  }
  return "user_quota";
}

/** 休眠：保存现场并停机，释放一个名额；回来发消息即可唤醒。 */
export async function sleepHost(productSessionId: string, force = true): Promise<void> {
  await apiRequest<unknown>(`/api/sandbox/sessions/${encodeURIComponent(productSessionId)}/pause`, {
    method: "POST",
    body: { force },
  });
}

/** 释放：同步对话历史后销毁主机；对话与文件仍在，回来发消息会重新启动。 */
export async function releaseHost(productSessionId: string, force = true): Promise<void> {
  await apiRequest<unknown>(`/api/sandbox/sessions/${encodeURIComponent(productSessionId)}/release`, {
    method: "POST",
    body: { force },
  });
}

/** A slot is free for `forSessionId` when the cap is not reached or some other host is merely idle. */
export function slotAvailableFor(overview: HostOverview, forSessionId: string): boolean {
  const own = overview.hosts.find((host) => host.productSessionId === forSessionId);
  if (own?.holdsSlot) return true;
  if (overview.queue?.some((item) => item.productSessionId !== forSessionId)) {
    return false;
  }
  const ownHasIdle = overview.hosts.some((host) => host.state === "idle" && host.productSessionId !== forSessionId);
  if (overview.platform && overview.platform.activeCount >= overview.platform.limit) {
    if (!ownHasIdle && (overview.platform.idleCount ?? 0) <= 0) {
      return false;
    }
  }
  if (overview.activeCount < overview.limit) return true;
  return ownHasIdle;
}
