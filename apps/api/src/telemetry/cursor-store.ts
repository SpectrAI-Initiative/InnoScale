import crypto from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { nanoid } from "nanoid";
import type { Pool, RowDataPacket } from "mysql2/promise";
import { telemetrySessionCursors } from "../../../../src/lib/db/schema";
import { createEmptyCorrelatorState, parseCorrelatorState } from "./correlator";
import type { TelemetryCursorRecord, TelemetryCursorStore } from "./types";

const schema = { telemetrySessionCursors };
type Row = typeof telemetrySessionCursors.$inferSelect;

export function telemetrySessionLockName(productSessionId: string): string {
  return `innoscale_tel_${crypto.createHash("sha1").update(productSessionId).digest("hex")}`;
}

function toRecord(row: Row): TelemetryCursorRecord {
  return {
    productSessionId: row.productSessionId,
    opencodeSessionId: row.opencodeSessionId,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    sandboxId: row.sandboxId,
    lastSeq: row.lastSeq,
    state: parseCorrelatorState(row.stateJson),
    lastSyncedAt: row.lastSyncedAt,
  };
}

export class MysqlTelemetryCursorStore implements TelemetryCursorStore {
  private readonly db: MySql2Database<typeof schema>;

  constructor(private readonly pool: Pool) {
    this.db = drizzle(pool, { schema, mode: "default" });
  }

  async get(productSessionId: string, opencodeSessionId: string): Promise<TelemetryCursorRecord | null> {
    const [row] = await this.db
      .select()
      .from(telemetrySessionCursors)
      .where(
        and(
          eq(telemetrySessionCursors.productSessionId, productSessionId),
          eq(telemetrySessionCursors.opencodeSessionId, opencodeSessionId),
        ),
      )
      .limit(1);
    return row ? toRecord(row) : null;
  }

  async upsert(record: TelemetryCursorRecord): Promise<void> {
    const now = record.lastSyncedAt || new Date().toISOString();
    const stateJson = JSON.stringify(record.state);
    await this.db
      .insert(telemetrySessionCursors)
      .values({
        id: nanoid(),
        productSessionId: record.productSessionId,
        opencodeSessionId: record.opencodeSessionId,
        workspaceId: record.workspaceId,
        ownerUserId: record.ownerUserId,
        sandboxId: record.sandboxId,
        lastSeq: record.lastSeq,
        stateJson,
        lastSyncedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .onDuplicateKeyUpdate({
        set: {
          workspaceId: record.workspaceId,
          ownerUserId: record.ownerUserId,
          sandboxId: record.sandboxId,
          lastSeq: record.lastSeq,
          stateJson,
          lastSyncedAt: now,
          updatedAt: now,
        },
      });
  }

  async withSessionLock<T>(
    productSessionId: string,
    fn: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    const lockName = telemetrySessionLockName(productSessionId);
    const connection = await this.pool.getConnection();
    try {
      const [rows] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, 0) AS acquired", [lockName]);
      if (rows[0]?.acquired !== 1) return { ran: false };
      try {
        return { ran: true, value: await fn() };
      } finally {
        await connection.query("SELECT RELEASE_LOCK(?)", [lockName]).catch(() => undefined);
      }
    } finally {
      connection.release();
    }
  }
}

export class MemoryTelemetryCursorStore implements TelemetryCursorStore {
  private readonly rows = new Map<string, TelemetryCursorRecord>();
  private readonly locks = new Set<string>();

  private key(productSessionId: string, opencodeSessionId: string): string {
    return `${productSessionId}\0${opencodeSessionId}`;
  }

  async get(productSessionId: string, opencodeSessionId: string): Promise<TelemetryCursorRecord | null> {
    const row = this.rows.get(this.key(productSessionId, opencodeSessionId));
    if (!row) return null;
    return {
      ...row,
      state: parseCorrelatorState(JSON.stringify(row.state)),
    };
  }

  async upsert(record: TelemetryCursorRecord): Promise<void> {
    this.rows.set(this.key(record.productSessionId, record.opencodeSessionId), {
      ...record,
      state: parseCorrelatorState(JSON.stringify(record.state)),
    });
  }

  async withSessionLock<T>(
    productSessionId: string,
    fn: () => Promise<T>,
  ): Promise<{ ran: true; value: T } | { ran: false }> {
    if (this.locks.has(productSessionId)) return { ran: false };
    this.locks.add(productSessionId);
    try {
      return { ran: true, value: await fn() };
    } finally {
      this.locks.delete(productSessionId);
    }
  }

  snapshot(): TelemetryCursorRecord[] {
    return [...this.rows.values()].map((row) => ({
      ...row,
      state: parseCorrelatorState(JSON.stringify(row.state ?? createEmptyCorrelatorState())),
    }));
  }
}
