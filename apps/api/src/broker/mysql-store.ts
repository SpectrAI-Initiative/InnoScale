import { lockScope, quotaPattern, sharesQuota } from "./store";
import crypto from "crypto";
import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { readControlPlaneEnv } from "../../../../src/lib/control-plane-env";
import { sandboxEvents, sandboxInstances } from "../../../../src/lib/db/schema";
import { ACTIVE_STATUSES, LIVE_STATUSES } from "./types";
import type {
  ProviderName,
  ReleaseReason,
  SandboxEvent,
  SandboxEventType,
  SandboxRecord,
  SandboxStatus,
  SandboxTierId,
} from "./types";
import type { SandboxPatch, SandboxStore } from "./store";

const schema = { sandboxInstances, sandboxEvents };
type Row = typeof sandboxInstances.$inferSelect;

/** Seconds a quota decision may wait for another instance holding the user's lock. */
const USER_LOCK_TIMEOUT_SECONDS = 15;

/** MySQL lock names are limited to 64 characters; user ids are up to 191. */
export function userLockName(userId: string): string {
  return `innoscale_sbx_${crypto.createHash("sha1").update(userId).digest("hex")}`;
}

function toRecord(row: Row): SandboxRecord {
  return {
    id: row.id,
    userId: row.userId,
    workspaceId: row.workspaceId,
    sessionId: row.sessionId,
    controlPlane: row.controlPlane,
    provider: row.provider as ProviderName,
    providerRef: row.providerRef,
    tier: row.tier as SandboxTierId,
    cpu: row.cpu,
    memoryMiB: row.memoryMib,
    diskGiB: row.diskGib,
    runtimePin: row.runtimePin,
    endpoint: row.endpoint,
    status: row.status as SandboxStatus,
    statusDetail: row.statusDetail,
    lastCheckpointId: row.lastCheckpointId,
    lastCheckpointAt: row.lastCheckpointAt,
    lastActiveAt: row.lastActiveAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    readyAt: row.readyAt,
    releasedAt: row.releasedAt,
    releaseReason: row.releaseReason as ReleaseReason | null,
    credentialKeyId: row.credentialKeyId ?? null,
  };
}

function toRowPatch(patch: SandboxPatch): Partial<Row> {
  const out: Partial<Row> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "memoryMiB") out.memoryMib = value as number;
    else if (key === "diskGiB") out.diskGib = value as number;
    else (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** Authoritative store: MySQL tables sandbox_instances / sandbox_events. */
export class MysqlSandboxStore implements SandboxStore {
  readonly controlPlane: string;
  private readonly db: MySql2Database<typeof schema>;

  constructor(private readonly pool: Pool, controlPlane: string = readControlPlaneEnv()) {
    this.controlPlane = controlPlane;
    this.db = drizzle(pool, { schema, mode: "default" });
  }

  async withUserLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const name = userLockName(userId);
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, ?) AS acquired", [
        name,
        USER_LOCK_TIMEOUT_SECONDS,
      ]);
      if (rows[0]?.acquired !== 1) {
        throw new Error("Timed out waiting for another sandbox request of this user");
      }
      try {
        return await fn();
      } finally {
        await connection.query("SELECT RELEASE_LOCK(?)", [name]);
      }
    } finally {
      connection.release();
    }
  }

  async withGlobalLock<T>(
    name: string,
    fn: () => Promise<T>,
    timeoutSec = USER_LOCK_TIMEOUT_SECONDS,
  ): Promise<T> {
    const lockName = `innoscale_sbx_${lockScope(this.controlPlane, name)}_${name}`.slice(0, 64);
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, ?) AS acquired", [
        lockName,
        timeoutSec,
      ]);
      if (rows[0]?.acquired !== 1) {
        throw new Error(`Timed out waiting for global sandbox lock (${name})`);
      }
      try {
        return await fn();
      } finally {
        await connection.query("SELECT RELEASE_LOCK(?)", [lockName]);
      }
    } finally {
      connection.release();
    }
  }

  async tryGlobalLock<T>(name: string, fn: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
    // Include the control plane so pre and prod maintenance can run in parallel.
    const lockName = `innoscale_sbx_${lockScope(this.controlPlane, name)}_${name}`.slice(0, 64);
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, 0) AS acquired", [lockName]);
      if (rows[0]?.acquired !== 1) return { ran: false };
      try {
        return { ran: true, value: await fn() };
      } finally {
        await connection.query("SELECT RELEASE_LOCK(?)", [lockName]);
      }
    } finally {
      connection.release();
    }
  }

  async insert(record: SandboxRecord): Promise<void> {
    await this.db.insert(sandboxInstances).values({
      ...record,
      controlPlane: this.controlPlane,
      memoryMib: record.memoryMiB,
      diskGib: record.diskGiB,
    });
  }

  async update(id: string, patch: SandboxPatch): Promise<SandboxRecord | null> {
    const values = toRowPatch(patch);
    if (Object.keys(values).length > 0) {
      await this.db
        .update(sandboxInstances)
        .set(values)
        .where(and(eq(sandboxInstances.id, id), eq(sandboxInstances.controlPlane, this.controlPlane)));
    }
    return this.get(id);
  }

  async updateIfStatus(
    id: string,
    expectedStatuses: readonly SandboxStatus[],
    patch: SandboxPatch,
  ): Promise<SandboxRecord | null> {
    if (expectedStatuses.length === 0) return null;
    const values = toRowPatch(patch);
    if (Object.keys(values).length === 0) {
      const current = await this.get(id);
      return current && expectedStatuses.includes(current.status) ? current : null;
    }
    const [result] = await this.db
      .update(sandboxInstances)
      .set(values)
      .where(
        and(
          eq(sandboxInstances.id, id),
          eq(sandboxInstances.controlPlane, this.controlPlane),
          inArray(sandboxInstances.status, [...expectedStatuses]),
        ),
      );
    if (result.affectedRows === 0) return null;
    return this.get(id);
  }

  async get(id: string): Promise<SandboxRecord | null> {
    const rows = await this.db
      .select()
      .from(sandboxInstances)
      .where(and(eq(sandboxInstances.id, id), eq(sandboxInstances.controlPlane, this.controlPlane)))
      .limit(1);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async findLiveBySession(sessionId: string): Promise<SandboxRecord | null> {
    const rows = await this.db
      .select()
      .from(sandboxInstances)
      .where(
        and(
          eq(sandboxInstances.sessionId, sessionId),
          eq(sandboxInstances.controlPlane, this.controlPlane),
          inArray(sandboxInstances.status, [...LIVE_STATUSES]),
        ),
      )
      .orderBy(desc(sandboxInstances.createdAt))
      .limit(1);
    return rows[0] ? toRecord(rows[0]) : null;
  }

  async listByUser(userId: string, statuses: readonly SandboxStatus[] = ACTIVE_STATUSES, scope: "local" | "account" = "local") {
    const sharedQuota = scope === "account" && sharesQuota(this.controlPlane);
    const rows = await this.db
      .select()
      .from(sandboxInstances)
      .where(
        and(
          eq(sandboxInstances.userId, userId),
          sharedQuota
            ? sql`${sandboxInstances.controlPlane} REGEXP ${quotaPattern}`
            : eq(sandboxInstances.controlPlane, this.controlPlane),
          inArray(sandboxInstances.status, [...statuses]),
        ),
      )
      .orderBy(asc(sandboxInstances.createdAt));
    return rows.map(toRecord);
  }

  async list(statuses: readonly SandboxStatus[] = LIVE_STATUSES) {
    const rows = await this.db
      .select()
      .from(sandboxInstances)
      .where(
        and(eq(sandboxInstances.controlPlane, this.controlPlane), inArray(sandboxInstances.status, [...statuses])),
      )
      .orderBy(asc(sandboxInstances.createdAt));
    return rows.map(toRecord);
  }

  async remoteSlotCounts(userIds: string[]) {
    if (!sharesQuota(this.controlPlane) || !userIds.length) return new Map<string, number>();
    const rows = await this.db
      .select({ userId: sandboxInstances.userId, n: sql<number>`count(*)` })
      .from(sandboxInstances)
      .where(and(
        inArray(sandboxInstances.userId, userIds),
        inArray(sandboxInstances.status, [...ACTIVE_STATUSES]),
        sql`${sandboxInstances.controlPlane} REGEXP ${quotaPattern}`,
        sql`${sandboxInstances.controlPlane} <> ${this.controlPlane}`,
      ))
      .groupBy(sandboxInstances.userId);
    return new Map(rows.map((row) => [row.userId, Number(row.n)]));
  }

  async countByStatus(statuses: readonly SandboxStatus[], userId?: string): Promise<number> {
    const conditions: SQL[] = [
      eq(sandboxInstances.controlPlane, this.controlPlane),
      inArray(sandboxInstances.status, [...statuses]),
    ];
    if (userId !== undefined) conditions.push(eq(sandboxInstances.userId, userId));
    const rows = await this.db
      .select({ n: sql<number>`count(*)` })
      .from(sandboxInstances)
      .where(and(...conditions));
    return Number(rows[0]?.n ?? 0);
  }

  async appendEvent(event: SandboxEvent): Promise<void> {
    await this.db.insert(sandboxEvents).values({
      ...event,
      detail: event.detail ? JSON.stringify(event.detail) : null,
    });
  }

  async listEvents(filter: { userId?: string; since?: string; until?: string }): Promise<SandboxEvent[]> {
    const conditions: SQL[] = [];
    if (filter.userId !== undefined) conditions.push(eq(sandboxEvents.userId, filter.userId));
    if (filter.since !== undefined) conditions.push(gte(sandboxEvents.createdAt, filter.since));
    if (filter.until !== undefined) conditions.push(lt(sandboxEvents.createdAt, filter.until));
    const rows = await this.db
      .select()
      .from(sandboxEvents)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(asc(sandboxEvents.createdAt));
    return rows.map((row) => ({
      id: row.id,
      instanceId: row.instanceId,
      userId: row.userId,
      sessionId: row.sessionId,
      type: row.type as SandboxEventType,
      coreSeconds: row.coreSeconds,
      detail: row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : null,
      createdAt: row.createdAt,
    }));
  }
}
