import { apiRequest } from "./http";

/**
 * contract(xinping-liu): the user's hosts ("主机") as the product shows them.
 * One host per conversation; the control plane maps the Broker's machine
 * states onto these five. See apps/api/src/broker/host-state.ts.
 *
 *   starting  启动中  creating            占名额
 *   running   运行中  busy (a turn runs)  占名额，不会被挤掉
 *   idle      待命中  bound (between turns) 占名额，开新任务时会被自动休眠
 *   sleeping  已休眠  paused              不占名额，发消息即唤醒
 *   none      已归档  no live host        不占名额，发消息即重新启动
 */
export type HostState = "starting" | "running" | "idle" | "sleeping" | "none";

export interface HostView {
  productSessionId: string;
  workspaceId: string;
  state: HostState;
  lastActiveAt: string | null;
  readyAt: string | null;
  holdsSlot: boolean;
  name?: string;
}

export interface HostOverview {
  limit: number;
  activeCount: number;
  hosts: HostView[];
  /** Platform-wide active count and cap (aggregate numbers only). */
  platform?: { limit: number; activeCount: number; idleCount?: number };
}

const HOST_STATES: readonly HostState[] = ["starting", "running", "idle", "sleeping", "none"];

export function parseHostState(value: unknown): HostState | null {
  return HOST_STATES.find((state) => state === value) ?? null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseHostOverview(value: unknown): HostOverview {
  const body = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const hosts = Array.isArray(body.hosts) ? body.hosts : [];
  const parsed: HostView[] = hosts.flatMap((item) => {
    const entry = (typeof item === "object" && item !== null ? item : {}) as Record<string, unknown>;
    const productSessionId = text(entry.productSessionId);
    const state = parseHostState(entry.state);
    if (!productSessionId || !state) return [];
    return [{
      productSessionId,
      workspaceId: text(entry.workspaceId) ?? "",
      state,
      lastActiveAt: text(entry.lastActiveAt),
      readyAt: text(entry.readyAt),
      holdsSlot: entry.holdsSlot === true || state === "starting" || state === "running" || state === "idle",
      ...(text(entry.name) ? { name: text(entry.name)! } : {}),
    }];
  });
  const limit = typeof body.limit === "number" && body.limit > 0 ? body.limit : 2;
  const activeCount = typeof body.activeCount === "number" ? body.activeCount : parsed.filter((h) => h.holdsSlot).length;
  const rawPlatform = (typeof body.platform === "object" && body.platform !== null ? body.platform : null) as Record<string, unknown> | null;
  const platform =
    rawPlatform && typeof rawPlatform.limit === "number" && rawPlatform.limit > 0
      ? {
          limit: rawPlatform.limit,
          activeCount: typeof rawPlatform.activeCount === "number" ? rawPlatform.activeCount : rawPlatform.limit,
          ...(typeof rawPlatform.idleCount === "number" ? { idleCount: rawPlatform.idleCount } : {}),
        }
      : undefined;
  return { limit, activeCount, hosts: parsed, ...(platform ? { platform } : {}) };
}

export async function fetchHostOverview(signal?: AbortSignal): Promise<HostOverview> {
  return parseHostOverview(await apiRequest<unknown>("/api/sandbox/overview", { signal, timeoutMs: 15_000 }));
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
  const ownHasIdle = overview.hosts.some((host) => host.state === "idle" && host.productSessionId !== forSessionId);
  if (overview.platform && overview.platform.activeCount >= overview.platform.limit) {
    if (!ownHasIdle && (overview.platform.idleCount ?? 0) <= 0) {
      return false;
    }
  }
  if (overview.activeCount < overview.limit) return true;
  return ownHasIdle;
}
