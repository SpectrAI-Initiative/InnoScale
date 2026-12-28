import { readControlPlaneEnv } from "../../../../src/lib/control-plane-env";
import { ACTIVE_STATUSES, LIVE_STATUSES } from "./types";
import type { SandboxEvent, SandboxRecord, SandboxStatus } from "./types";

export const quotaPattern = "^(prod|pre[0-9]*)$";
const shared = new RegExp(quotaPattern);
export function sharesQuota(plane: string) { return shared.test(plane); }
export function lockScope(plane: string, name: string) {
  return name === "slot_alloc" && sharesQuota(plane) ? "prod" : plane;
}

export type SandboxPatch = Partial<
  Omit<SandboxRecord, "id" | "userId" | "workspaceId" | "sessionId" | "controlPlane" | "createdAt">
>;

/**
 * Persistence for sandbox instances and events. The MySQL implementation is
 * authoritative across app instances; MemorySandboxStore serves unit tests and
 * control-plane mocks.
 *
 * Every store is scoped to one control plane (`CONTROL_PLANE_ENV`) so pre and
 * prod can share a business database without reclaiming each other's sandboxes.
 */
export interface SandboxStore {
  /** Control plane this store reads and writes. */
  readonly controlPlane: string;
  /** Serialise quota decisions for one user across processes. */
  withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T>;
  /** Serialise platform-wide quota/slot allocation across processes. */
  withGlobalLock<T>(name: string, fn: () => Promise<T>, timeoutSec?: number): Promise<T>;
  /**
   * Run fn only if no other process holds the named lock right now
   * (e.g. one maintenance pass across all app instances).
   */
  tryGlobalLock<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
  insert(record: SandboxRecord): Promise<void>;
  update(id: string, patch: SandboxPatch): Promise<SandboxRecord | null>;
  /** Atomically apply `patch` only if the row currently has one of `expectedStatuses`. */
  updateIfStatus(
    id: string,
    expectedStatuses: readonly SandboxStatus[],
    patch: SandboxPatch,
  ): Promise<SandboxRecord | null>;
  get(id: string): Promise<SandboxRecord | null>;
  /** Newest non-final (creating/bound/busy/paused) sandbox of a session on this control plane. */
  findLiveBySession(sessionId: string): Promise<SandboxRecord | null>;
  listByUser(userId: string, statuses?: readonly SandboxStatus[], scope?: "local" | "account"): Promise<SandboxRecord[]>;
  list(statuses?: readonly SandboxStatus[]): Promise<SandboxRecord[]>;
  remoteSlotCounts(userIds: string[]): Promise<Map<string, number>>;
  countByStatus(statuses: readonly SandboxStatus[], userId?: string): Promise<number>;
  appendEvent(event: SandboxEvent): Promise<void>;
  listEvents(filter: { userId?: string; since?: string; until?: string }): Promise<SandboxEvent[]>;
}

/** In-process store. Not shared between processes; never use it in production. */
export class MemorySandboxStore implements SandboxStore {
  readonly records: Map<string, SandboxRecord>;
  readonly events: SandboxEvent[] = [];
  readonly controlPlane: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private static readonly queues = new WeakMap<Map<string, SandboxRecord>, Map<string, Promise<unknown>>>();
  private readonly globalLockQueues: Map<string, Promise<unknown>>;

  constructor(controlPlane: string = readControlPlaneEnv(), records: Map<string, SandboxRecord> = new Map()) {
    this.controlPlane = controlPlane;
    this.records = records;
    this.globalLockQueues = MemorySandboxStore.queues.get(records) ?? new Map();
    MemorySandboxStore.queues.set(records, this.globalLockQueues);
  }

  async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(userId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(userId, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(userId) === settled) this.locks.delete(userId);
    }
  }

  async withGlobalLock<T>(name: string, fn: () => Promise<T>): Promise<T> {
    name = lockScope(this.controlPlane, name) + ":" + name;
    const previous = this.globalLockQueues.get(name) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.globalLockQueues.set(name, settled);
    try {
      return await run;
    } finally {
      if (this.globalLockQueues.get(name) === settled) this.globalLockQueues.delete(name);
    }
  }

  private readonly globalLocks = new Set<string>();

  async tryGlobalLock<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.globalLocks.has(name)) return { ran: false };
    this.globalLocks.add(name);
    try {
      return { ran: true, value: await fn() };
    } finally {
      this.globalLocks.delete(name);
    }
  }

  async insert(record: SandboxRecord): Promise<void> {
    if (this.records.has(record.id)) throw new Error(`duplicate sandbox ${record.id}`);
    this.records.set(record.id, { ...record, controlPlane: this.controlPlane });
  }

  async update(id: string, patch: SandboxPatch): Promise<SandboxRecord | null> {
    const current = this.records.get(id);
    if (!current || current.controlPlane !== this.controlPlane) return null;
    const next = { ...current, ...patch, controlPlane: this.controlPlane };
    this.records.set(id, next);
    return { ...next };
  }

  async updateIfStatus(
    id: string,
    expectedStatuses: readonly SandboxStatus[],
    patch: SandboxPatch,
  ): Promise<SandboxRecord | null> {
    const current = this.records.get(id);
    if (!current || current.controlPlane !== this.controlPlane || !expectedStatuses.includes(current.status)) {
      return null;
    }
    const next = { ...current, ...patch, controlPlane: this.controlPlane };
    this.records.set(id, next);
    return { ...next };
  }

  async get(id: string): Promise<SandboxRecord | null> {
    const r = this.records.get(id);
    if (!r || r.controlPlane !== this.controlPlane) return null;
    return { ...r };
  }

  async findLiveBySession(sessionId: string): Promise<SandboxRecord | null> {
    const live = [...this.records.values()]
      .filter(
        (r) =>
          r.controlPlane === this.controlPlane &&
          r.sessionId === sessionId &&
          LIVE_STATUSES.includes(r.status),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return live[0] ? { ...live[0] } : null;
  }

  async listByUser(userId: string, statuses: readonly SandboxStatus[] = ACTIVE_STATUSES, scope: "local" | "account" = "local") {
    const sharedQuota = scope === "account" && sharesQuota(this.controlPlane);
    return [...this.records.values()]
      .filter(
        (r) =>
          (sharedQuota ? sharesQuota(r.controlPlane) : r.controlPlane === this.controlPlane) &&
          r.userId === userId &&
          statuses.includes(r.status),
      )
      .map((r) => ({ ...r }));
  }

  async list(statuses: readonly SandboxStatus[] = LIVE_STATUSES) {
    return [...this.records.values()]
      .filter((r) => r.controlPlane === this.controlPlane && statuses.includes(r.status))
      .map((r) => ({ ...r }));
  }

  async remoteSlotCounts(userIds: string[]) {
    const counts = new Map<string, number>();
    if (!sharesQuota(this.controlPlane)) return counts;
    const users = new Set(userIds);
    for (const row of this.records.values()) {
      if (row.controlPlane !== this.controlPlane && sharesQuota(row.controlPlane) &&
          users.has(row.userId) && ACTIVE_STATUSES.includes(row.status)) {
        counts.set(row.userId, (counts.get(row.userId) ?? 0) + 1);
      }
    }
    return counts;
  }

  async countByStatus(statuses: readonly SandboxStatus[], userId?: string) {
    return [...this.records.values()].filter(
      (r) =>
        r.controlPlane === this.controlPlane &&
        statuses.includes(r.status) &&
        (userId === undefined || r.userId === userId),
    ).length;
  }

  async appendEvent(event: SandboxEvent): Promise<void> {
    this.events.push({ ...event });
  }

  async listEvents(filter: { userId?: string; since?: string; until?: string }) {
    return this.events.filter(
      (e) =>
        (filter.userId === undefined || e.userId === filter.userId) &&
        (filter.since === undefined || e.createdAt >= filter.since) &&
        (filter.until === undefined || e.createdAt < filter.until),
    );
  }
}
