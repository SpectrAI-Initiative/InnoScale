import { ACTIVE_STATUSES, LIVE_STATUSES } from "./types";
import type { SandboxEvent, SandboxRecord, SandboxStatus } from "./types";

export type SandboxPatch = Partial<
  Omit<SandboxRecord, "id" | "userId" | "workspaceId" | "sessionId" | "createdAt">
>;

/**
 * Persistence for sandbox instances and events. The MySQL implementation is
 * authoritative across app instances; MemorySandboxStore serves unit tests and
 * control-plane mocks.
 */
export interface SandboxStore {
  /** Serialise quota decisions for one user across processes. */
  withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T>;
  /**
   * Run fn only if no other process holds the named lock right now
   * (e.g. one maintenance pass across all app instances).
   */
  tryGlobalLock<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }>;
  insert(record: SandboxRecord): Promise<void>;
  update(id: string, patch: SandboxPatch): Promise<SandboxRecord | null>;
  get(id: string): Promise<SandboxRecord | null>;
  /** Newest non-final (creating/bound/busy/paused) sandbox of a session. */
  findLiveBySession(sessionId: string): Promise<SandboxRecord | null>;
  listByUser(userId: string, statuses?: readonly SandboxStatus[]): Promise<SandboxRecord[]>;
  list(statuses?: readonly SandboxStatus[]): Promise<SandboxRecord[]>;
  countByStatus(statuses: readonly SandboxStatus[], userId?: string): Promise<number>;
  appendEvent(event: SandboxEvent): Promise<void>;
  listEvents(filter: { userId?: string; since?: string; until?: string }): Promise<SandboxEvent[]>;
}

/** In-process store. Not shared between processes; never use it in production. */
export class MemorySandboxStore implements SandboxStore {
  readonly records = new Map<string, SandboxRecord>();
  readonly events: SandboxEvent[] = [];
  private readonly locks = new Map<string, Promise<unknown>>();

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
    this.records.set(record.id, { ...record });
  }

  async update(id: string, patch: SandboxPatch): Promise<SandboxRecord | null> {
    const current = this.records.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    this.records.set(id, next);
    return { ...next };
  }

  async get(id: string): Promise<SandboxRecord | null> {
    const r = this.records.get(id);
    return r ? { ...r } : null;
  }

  async findLiveBySession(sessionId: string): Promise<SandboxRecord | null> {
    const live = [...this.records.values()]
      .filter((r) => r.sessionId === sessionId && LIVE_STATUSES.includes(r.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return live[0] ? { ...live[0] } : null;
  }

  async listByUser(userId: string, statuses: readonly SandboxStatus[] = ACTIVE_STATUSES) {
    return [...this.records.values()]
      .filter((r) => r.userId === userId && statuses.includes(r.status))
      .map((r) => ({ ...r }));
  }

  async list(statuses: readonly SandboxStatus[] = LIVE_STATUSES) {
    return [...this.records.values()].filter((r) => statuses.includes(r.status)).map((r) => ({ ...r }));
  }

  async countByStatus(statuses: readonly SandboxStatus[], userId?: string) {
    return [...this.records.values()].filter(
      (r) => statuses.includes(r.status) && (userId === undefined || r.userId === userId),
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
