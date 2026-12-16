import { and, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { readControlPlaneEnv } from "@/lib/control-plane-env";
import { db } from "@/lib/db";
import { agentRuntimeSessions } from "@/lib/db/schema";

/** `pending` until the first runtime session exists, `ready` after that. */
export type RuntimeState = "pending" | "ready";

/** One product session bound to the runtime sessions created under it. */
export interface RuntimeSession {
  id: string;
  productSessionId: string;
  /** Control plane that owns this binding (`CONTROL_PLANE_ENV`). */
  controlPlane: string;
  workspaceId: string;
  /** Owner of the product session's history (the workspace owner), not the caller. */
  ownerUserId: string;
  runtime: string;
  directory: string;
  sandboxId: string;
  /** Every OpenCode session created under the product session. */
  opencodeSessionIds: string[];
  runtimePin: string;
  l2CheckpointKey: string | null;
  state: RuntimeState;
}

/** What a caller provides for a new binding; the store fills in the rest. */
export type RuntimeSessionValues = Omit<
  RuntimeSession,
  "id" | "controlPlane" | "opencodeSessionIds" | "l2CheckpointKey" | "state"
>;

/**
 * Read/write access to the mapping table. The Gateway consults it on every
 * request, so lookups go through the unique index on (product session, control plane).
 */
export interface BindOptions {
  /**
   * The sandbox changed but was restored from the previous one's checkpoint
   * (L2), so the runtime still holds the previous OpenCode sessions: keep
   * their ids instead of starting the conversation over.
   */
  keepSessionIds?: boolean;
}

export interface RuntimeSessionStore {
  readonly controlPlane: string;
  findByProductSessionId(productSessionId: string): Promise<RuntimeSession | null>;
  /**
   * Creates the binding, or refreshes the fields derived from the workspace and
   * the configuration on an existing one (owner, directory, sandbox, pin), so
   * a folder that moved or a workspace that changed hands takes effect at the
   * next bind. Two requests racing for one product session produce one row
   * per control plane.
   */
  bind(values: RuntimeSessionValues, options?: BindOptions): Promise<RuntimeSession>;
  /**
   * Applies `mutate` to the session id list. Requests can change the same
   * binding at once, so a lost race is retried on the fresh list; `mutate`
   * should therefore be a set-like add or remove.
   */
  updateSessionIds(
    id: string,
    mutate: (ids: string[]) => string[],
  ): Promise<RuntimeSession>;
  /**
   * Drops the binding for a deleted product session on this control plane.
   * Idempotent: a session that was never bound is a no-op. The sandbox must
   * already be released; this only removes the control-plane row.
   */
  deleteByProductSessionId(productSessionId: string): Promise<void>;
  /**
   * Drops every runtime binding under a deleted workspace on this control
   * plane (U42). Sandboxes should already be released before calling this.
   */
  deleteByWorkspaceId(workspaceId: string): Promise<void>;
}

type Row = typeof agentRuntimeSessions.$inferSelect;

// Every lost race costs one attempt, so this bounds the concurrent writers one call can outrun.
const ID_UPDATE_ATTEMPTS = 8;

function parseSessionIds(text: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter((id): id is string => typeof id === "string");
}

function toRuntimeSession(row: Row): RuntimeSession {
  return {
    id: row.id,
    productSessionId: row.productSessionId,
    controlPlane: row.controlPlane,
    workspaceId: row.workspaceId,
    ownerUserId: row.ownerUserId,
    runtime: row.runtime,
    directory: row.directory,
    sandboxId: row.sandboxId,
    opencodeSessionIds: parseSessionIds(row.opencodeSessionIds),
    runtimePin: row.runtimePin,
    l2CheckpointKey: row.l2CheckpointKey,
    state: row.state === "ready" ? "ready" : "pending",
  };
}

/** The columns that follow from a session id list; the first id is kept as a plain column. */
function sessionIdsColumns(ids: string[]) {
  return {
    opencodeSessionIds: JSON.stringify(ids),
    opencodeSessionId: ids[0] ?? null,
    state: ids.length > 0 ? "ready" : "pending",
  };
}

export function createMysqlRuntimeSessions(controlPlane: string = readControlPlaneEnv()): RuntimeSessionStore {
  async function selectById(id: string): Promise<Row | undefined> {
    const [row] = await db
      .select()
      .from(agentRuntimeSessions)
      .where(and(eq(agentRuntimeSessions.id, id), eq(agentRuntimeSessions.controlPlane, controlPlane)))
      .limit(1);
    return row;
  }

  async function findRuntimeSession(productSessionId: string): Promise<RuntimeSession | null> {
    const [row] = await db
      .select()
      .from(agentRuntimeSessions)
      .where(
        and(
          eq(agentRuntimeSessions.productSessionId, productSessionId),
          eq(agentRuntimeSessions.controlPlane, controlPlane),
        ),
      )
      .limit(1);
    return row ? toRuntimeSession(row) : null;
  }

  async function bindRuntimeSession(values: RuntimeSessionValues, options: BindOptions = {}): Promise<RuntimeSession> {
    const now = new Date().toISOString();
    const previous = await findRuntimeSession(values.productSessionId);
    const sandboxMoved = previous !== null && previous.sandboxId !== values.sandboxId && !options.keepSessionIds;
    await db
      .insert(agentRuntimeSessions)
      .values({
        ...values,
        controlPlane,
        id: nanoid(),
        opencodeSessionIds: "[]",
        state: "pending",
        createdAt: now,
        updatedAt: now,
      })
      .onDuplicateKeyUpdate({
        set: {
          ownerUserId: values.ownerUserId,
          directory: values.directory,
          sandboxId: values.sandboxId,
          runtimePin: values.runtimePin,
          updatedAt: now,
          // The previous runtime's session ids do not exist on a new sandbox,
          // unless the new one was restored from the old one's checkpoint.
          ...(sandboxMoved ? sessionIdsColumns([]) : {}),
        },
      });
    const stored = await findRuntimeSession(values.productSessionId);
    if (!stored) throw new Error("Runtime session binding was not persisted");
    return stored;
  }

  async function updateRuntimeSessionIds(
    id: string,
    mutate: (ids: string[]) => string[],
  ): Promise<RuntimeSession> {
    for (let attempt = 0; attempt < ID_UPDATE_ATTEMPTS; attempt += 1) {
      const current = await selectById(id);
      if (!current) throw new Error(`Runtime session binding ${id} does not exist`);
      const columns = sessionIdsColumns(mutate(parseSessionIds(current.opencodeSessionIds)));
      if (columns.opencodeSessionIds === current.opencodeSessionIds) {
        return toRuntimeSession(current);
      }
      // Compare-and-swap: the WHERE clause still names the list read above, so
      // one matched row means this write landed; zero means another request got
      // there first. Reading the row back instead would mistake a later write
      // for a lost one and run `mutate` twice.
      const [result] = await db
        .update(agentRuntimeSessions)
        .set({ ...columns, updatedAt: new Date().toISOString() })
        .where(
          and(
            eq(agentRuntimeSessions.id, id),
            eq(agentRuntimeSessions.controlPlane, controlPlane),
            eq(agentRuntimeSessions.opencodeSessionIds, current.opencodeSessionIds),
          ),
        );
      if (result.affectedRows === 1) {
        return toRuntimeSession({ ...current, ...columns });
      }
    }
    throw new Error(`Runtime session ids of binding ${id} kept changing`);
  }

  async function deleteRuntimeSession(productSessionId: string): Promise<void> {
    await db
      .delete(agentRuntimeSessions)
      .where(
        and(
          eq(agentRuntimeSessions.productSessionId, productSessionId),
          eq(agentRuntimeSessions.controlPlane, controlPlane),
        ),
      );
  }

  async function deleteRuntimeSessionsByWorkspace(workspaceId: string): Promise<void> {
    await db
      .delete(agentRuntimeSessions)
      .where(
        and(
          eq(agentRuntimeSessions.workspaceId, workspaceId),
          eq(agentRuntimeSessions.controlPlane, controlPlane),
        ),
      );
  }

  return {
    controlPlane,
    findByProductSessionId: findRuntimeSession,
    bind: bindRuntimeSession,
    updateSessionIds: updateRuntimeSessionIds,
    deleteByProductSessionId: deleteRuntimeSession,
    deleteByWorkspaceId: deleteRuntimeSessionsByWorkspace,
  };
}

/** Default store for this process; scoped by `CONTROL_PLANE_ENV` at import time. */
export const mysqlRuntimeSessions: RuntimeSessionStore = createMysqlRuntimeSessions();
