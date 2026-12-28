import { nanoid } from "nanoid";
import { signSessionToken } from "@/lib/auth/session-signature";
import { historyOwnerId } from "@/lib/storage/agent-history";
import type { AuthContext } from "@/types/auth";
import { createRequestAuthenticator } from "../auth";
import type { AppDeps, RuntimeTarget } from "../deps";
import type {
  RuntimeSession,
  RuntimeSessionStore,
  RuntimeSessionValues,
  BindOptions,
} from "../runtime-sessions";

export interface MemoryWorkspace {
  id: string;
  folderPath: string;
  ownerUserId: string | null;
}

export interface MemoryDepsOptions {
  /** Known users. A request is one of them when its signed session token is the user's `token`. */
  users: AuthContext[];
  workspaces: MemoryWorkspace[];
  /** Product sessions that exist in Agent History, as `ownerUserId/workspaceId/productSessionId`. */
  productSessions?: string[];
  runtime: RuntimeTarget;
  /** What Billing and the Broker would answer; absent means nothing is refused. */
  eligibility?: AppDeps["checkEligibility"];
  /** COS transcripts, keyed `ownerUserId/workspaceId/productSessionId`. */
  transcripts?: Record<string, { sessionId: string; messages: unknown[] }>;
}

/**
 * In-memory stand-ins for the real dependencies, with the same rules: the
 * signature cookie is verified by the real authenticator, a workspace is
 * usable by its owner or an admin, a binding is visible to its owner or an
 * admin. Used by the tests and the smoke run; never bundled into the image.
 */
export function createMemoryDeps(options: MemoryDepsOptions) {
  const productSessions = new Set(options.productSessions ?? []);

  const controlPlane = "test";
  const runtimeSessions: RuntimeSessionStore & { rows: Map<string, RuntimeSession> } = {
    controlPlane,
    rows: new Map(),
    async findByProductSessionId(productSessionId) {
      const row = this.rows.get(productSessionId);
      return row ? { ...row, opencodeSessionIds: [...row.opencodeSessionIds] } : null;
    },
    async bind(values: RuntimeSessionValues, options: BindOptions = {}) {
      const existing = this.rows.get(values.productSessionId);
      const sandboxMoved = Boolean(existing && existing.sandboxId !== values.sandboxId && !options.keepSessionIds);
      const row: RuntimeSession = existing
        ? {
            ...existing,
            ownerUserId: values.ownerUserId,
            directory: values.directory,
            sandboxId: values.sandboxId,
            runtimePin: values.runtimePin,
            ...(sandboxMoved ? { opencodeSessionIds: [], state: "pending" as const } : {}),
          }
        : {
            ...values,
            controlPlane,
            id: nanoid(),
            opencodeSessionIds: [],
            l2CheckpointKey: null,
            state: "pending",
          };
      this.rows.set(values.productSessionId, row);
      return { ...row, opencodeSessionIds: [...row.opencodeSessionIds] };
    },
    async updateSessionIds(id, mutate) {
      for (const [key, row] of this.rows) {
        if (row.id !== id) continue;
        const opencodeSessionIds = mutate([...row.opencodeSessionIds]);
        const next = {
          ...row,
          opencodeSessionIds,
          state: opencodeSessionIds.length > 0 ? ("ready" as const) : ("pending" as const),
        };
        this.rows.set(key, next);
        return { ...next, opencodeSessionIds: [...opencodeSessionIds] };
      }
      throw new Error(`Runtime session binding ${id} does not exist`);
    },
    async deleteByProductSessionId(productSessionId) {
      this.rows.delete(productSessionId);
    },
  };

  const deps: AppDeps = {
    authenticate: createRequestAuthenticator((token) =>
      Promise.resolve(options.users.find((user) => user.token === token) ?? null),
    ),
    runtimeSessions,
    async resolveWorkspace(auth: AuthContext, workspaceId: string) {
      const workspace = options.workspaces.find((item) => item.id === workspaceId);
      if (!workspace) return null;
      if (auth.user.role !== "admin" && workspace.ownerUserId !== auth.user.id) return null;
      return { directory: workspace.folderPath, ownerUserId: historyOwnerId(workspace) };
    },
    async productSessionExists(input) {
      return productSessions.has(
        `${input.ownerUserId}/${input.workspaceId}/${input.productSessionId}`,
      );
    },
    async loadOpenCodeTranscript(input) {
      return options.transcripts?.[`${input.ownerUserId}/${input.workspaceId}/${input.productSessionId}`] ?? null;
    },
    runtime: options.runtime,
    checkEligibility: options.eligibility,
  };

  return { deps, runtimeSessions };
}

/** A signed Cookie header for a user of `createMemoryDeps`, as the login flow would set it. */
export function cookieFor(user: AuthContext): string {
  return `INNOSCALE_session=${user.token}; INNOSCALE_session_sig=${signSessionToken(user.token)}`;
}
