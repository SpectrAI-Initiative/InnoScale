import { eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { db } from "@/lib/db";
import { isUniqueConstraintError } from "@/lib/db/errors";
import { agentRuntimeSessions } from "@/lib/db/schema";

export type RuntimeSessionRow = typeof agentRuntimeSessions.$inferSelect;
export type RuntimeSessionInsert = typeof agentRuntimeSessions.$inferInsert;

export interface RuntimeSessionKey {
  workspaceId: string;
  ownerUserId: string;
  productSessionKey: string;
}

export interface RuntimeSessionPatch {
  opencodeSessionId?: string;
  runtimeId?: string;
  runtimePin?: string;
  turnCount?: number;
  lastEventSeq?: string;
  state?: string;
}

export async function findRuntimeSession(key: RuntimeSessionKey): Promise<RuntimeSessionRow | null> {
  const [row] = await db
    .select()
    .from(agentRuntimeSessions)
    .where(eq(agentRuntimeSessions.productSessionKey, key.productSessionKey))
    .limit(1);
  if (!row || row.workspaceId !== key.workspaceId || row.ownerUserId !== key.ownerUserId) return null;
  return row;
}

/** Fields callers provide for a new mapping; ids, counters and timestamps are filled in. */
export type RuntimeSessionValues = Omit<
  RuntimeSessionInsert,
  "id" | "turnCount" | "lastEventSeq" | "state" | "createdAt" | "updatedAt"
>;

/** Inserts the mapping; when two requests race for the same key the first row wins. */
export async function insertRuntimeSession(values: RuntimeSessionValues): Promise<RuntimeSessionRow> {
  const now = new Date().toISOString();
  const row: RuntimeSessionInsert = {
    ...values,
    id: nanoid(),
    turnCount: 0,
    lastEventSeq: "0",
    state: "ready",
    createdAt: now,
    updatedAt: now,
  };
  try {
    await db.insert(agentRuntimeSessions).values(row);
  } catch (error) {
    if (!isUniqueConstraintError(error)) throw error;
  }
  const [stored] = await db
    .select()
    .from(agentRuntimeSessions)
    .where(eq(agentRuntimeSessions.productSessionKey, row.productSessionKey))
    .limit(1);
  if (!stored) throw new Error("Runtime session mapping was not persisted");
  return stored;
}

export async function updateRuntimeSession(id: string, patch: RuntimeSessionPatch): Promise<void> {
  await db
    .update(agentRuntimeSessions)
    .set({ ...patch, updatedAt: new Date().toISOString() })
    .where(eq(agentRuntimeSessions.id, id));
}
