import { ACTIVE_STATUSES, type SandboxRecord, type SandboxStatus } from "./types";

/**
 * What a user sees for a session's sandbox ("主机"). The Broker keeps six
 * machine states; the product only ever shows these four plus `none`:
 *
 * | Broker     | Host       | 中文     | Holds a quota slot | Can be yielded |
 * |------------|------------|----------|--------------------|----------------|
 * | creating   | starting   | 启动中   | yes                | no             |
 * | busy       | running    | 运行中   | yes                | no             |
 * | bound      | idle       | 待命中   | yes                | yes            |
 * | paused     | sleeping   | 已休眠   | no                 | —              |
 * | (none)     | none       | 已归档   | no                 | —              |
 *
 * `bound` = 开着机等你说下一句（0 秒响应，但占名额）；
 * `paused` = 合盖休眠（不占名额，回来时 2–5 秒唤醒）。
 */
export type HostState = "starting" | "running" | "idle" | "sleeping" | "none";

export function hostStateOf(status: SandboxStatus | null | undefined): HostState {
  switch (status) {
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

/** Whether a host in this state counts against the per-user active quota. */
export function holdsQuotaSlot(status: SandboxStatus): boolean {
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
    state: hostStateOf(record.status),
    lastActiveAt: record.lastActiveAt,
    readyAt: record.readyAt,
    holdsSlot: holdsQuotaSlot(record.status),
    ...(name ? { name } : {}),
  };
}

export interface QueuedHostView {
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
  /** Every live host of the user (active + sleeping), newest activity first. */
  hosts: HostView[];
  /** Platform-wide active count and cap (aggregate numbers only). */
  platform?: { limit: number; activeCount: number; idleCount?: number };
  /** Current user's backend-queued/dispatching sessions, FIFO ordered. */
  queue?: QueuedHostView[];
}

const ORDER: Record<HostState, number> = { running: 0, starting: 1, idle: 2, sleeping: 3, none: 4 };

export function presentOverview(
  records: SandboxRecord[],
  limit: number,
  names: Map<string, string> = new Map(),
  platform?: { limit: number; activeCount: number; idleCount?: number },
  queue?: QueuedHostView[],
): HostOverview {
  const hosts = records
    .map((record) => presentHost(record, names.get(record.sessionId)))
    .sort((a, b) => ORDER[a.state] - ORDER[b.state] || b.lastActiveAt.localeCompare(a.lastActiveAt));
  return {
    limit,
    activeCount: hosts.filter((host) => host.holdsSlot).length,
    hosts,
    ...(platform ? { platform } : {}),
    ...(queue ? { queue } : {}),
  };
}
