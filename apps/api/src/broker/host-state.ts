import { ACTIVE_STATUSES, type SandboxRecord, type SandboxStatus } from "./types";

/**
 * What a user sees for a session's sandbox ("主机"). The Broker persists
 * transitional states in MySQL and accepts older statusDetail markers (`pausing`
 * / `releasing`) so the UI never displays stale slot-holding dots while a host
 * is shutting down or yielding:
 *
 * | Broker                   | Host       | 中文     | Holds a quota slot | Can be yielded |
 * |--------------------------|------------|----------|--------------------|----------------|
 * | creating                 | starting   | 启动中   | yes                | no             |
 * | busy                     | running    | 运行中   | yes                | no             |
 * | bound                    | idle       | 待命中   | yes                | yes            |
 * | bound/busy (pausing)     | pausing    | 休眠中   | no                 | —              |
 * | live (releasing)         | releasing  | 释放中   | no                 | —              |
 * | paused                   | sleeping   | 已休眠   | no                 | —              |
 * | (none)                   | none       | 已归档   | no                 | —              |
 */
export type HostState = "starting" | "running" | "idle" | "pausing" | "releasing" | "sleeping" | "none";

export function hostStateOf(
  status: SandboxStatus | null | undefined,
  statusDetail?: string | null,
): HostState {
  if (status === "creating" || status === "bound" || status === "busy") {
    if (statusDetail === "pausing") return "pausing";
    if (statusDetail === "releasing") return "releasing";
  }
  switch (status) {
    case "pausing":
    case "releasing":
      return status;
    case "creating":
      return "starting";
    case "busy":
      return "running";
    case "bound":
      return "idle";
    case "paused":
      return "sleeping";
    default:
      return "none";
  }
}

/** Whether a host in this state counts against the per-user active quota in the UI. */
export function holdsQuotaSlot(status: SandboxStatus, statusDetail?: string | null): boolean {
  if (statusDetail === "pausing" || statusDetail === "releasing") return false;
  return ACTIVE_STATUSES.includes(status);
}

export interface HostView {
  productSessionId: string;
  workspaceId: string;
  state: HostState;
  /** Last activity (turn start/end, gateway traffic). ISO 8601. */
  lastActiveAt: string;
  /** When the host was last ready (created/resumed). ISO 8601 or null. */
  readyAt: string | null;
  /** Whether the host currently holds one of the user's active slots. */
  holdsSlot: boolean;
  /** Session name from Agent History, when the control plane could read it. */
  name?: string;
}

export function presentHost(record: SandboxRecord, name?: string): HostView {
  return {
    productSessionId: record.sessionId,
    workspaceId: record.workspaceId,
    state: hostStateOf(record.status, record.statusDetail),
    lastActiveAt: record.lastActiveAt,
    readyAt: record.readyAt,
    holdsSlot: holdsQuotaSlot(record.status, record.statusDetail),
    ...(name ? { name } : {}),
  };
}

export interface QueuedHostView {
  queueId?: string;
  cancellable?: boolean;
  productSessionId: string;
  workspaceId: string;
  status: "queued" | "dispatching";
  reason: "user_quota" | "platform_capacity";
  prompt: string | null;
  /** 1-based FIFO position among this user's own queued/dispatching items. */
  userPosition: number;
  userTotal: number;
  /** Total global queued/dispatching items ahead of this item (integer only; zero tenant leakage). */
  aheadCount: number;
  createdAt: string;
  name?: string;
}

export interface HostOverview {
  /** Per-user active cap (creating + running + idle). */
  limit: number;
  /** Hosts currently holding a slot. */
  activeCount: number;
  /** Every live host of the user (active + transitional + sleeping), newest activity first. */
  hosts: HostView[];
  remoteHosts?: (HostView & { environment: string })[];
  /** Platform-wide active count and cap (aggregate numbers only). */
  platform?: { limit: number; activeCount: number; idleCount?: number };
  /** Current user's backend-queued/dispatching sessions, FIFO ordered. */
  queue?: QueuedHostView[];
  /** Monotonic server version emitted with SSE pushes and overview polls. */
  version?: number;
}

const ORDER: Record<HostState, number> = {
  running: 0,
  starting: 1,
  idle: 2,
  pausing: 3,
  releasing: 4,
  sleeping: 5,
  none: 6,
};

export function presentOverview(
  records: SandboxRecord[],
  limit: number,
  names: Map<string, string> = new Map(),
  platform?: { limit: number; activeCount: number; idleCount?: number },
  queue?: QueuedHostView[],
  version?: number,
  localPlane?: string,
): HostOverview {
  // A new instance can be bound before its queued first prompt starts.
  // Keep the slot visible as starting until dispatch marks it busy.
  const dispatching = new Set(queue?.filter((item) => item.status === "dispatching" && item.prompt?.trim())
    .map((item) => item.productSessionId));
  const remoteHosts = records
    .filter((r) => localPlane && r.controlPlane !== localPlane && holdsQuotaSlot(r.status, r.statusDetail))
    .map((r) => ({ ...presentHost(r, names.get(r.sessionId)), environment: r.controlPlane }));
  const hosts = records
    .filter((r) => !localPlane || r.controlPlane === localPlane)
    .map((record) => {
      const host = presentHost(record, names.get(record.sessionId));
      if (host.state === "idle" && dispatching.has(record.sessionId)) host.state = "starting";
      return host;
    })
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.lastActiveAt.localeCompare(a.lastActiveAt));
  return {
    limit,
    ...(remoteHosts.length ? { remoteHosts } : {}),
    activeCount: remoteHosts.length + hosts.filter((host) => host.holdsSlot).length,
    hosts,
    ...(platform ? { platform } : {}),
    ...(queue ? { queue } : {}),
    ...(version !== undefined ? { version } : {}),
  };
}
