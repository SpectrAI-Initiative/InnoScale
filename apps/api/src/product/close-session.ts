import type { RuntimeSessionStore } from "../runtime-sessions";
import { SandboxError, SandboxNotFoundError } from "../broker/errors";
import type { ReleaseInput } from "../broker/types";
import type { SessionCloseRefusal } from "./http";

/**
 * What session deletion needs from the Broker: checkpoint, L1 export, then
 * destroy. A missing sandbox is not a failure — the session may never have
 * been continued.
 */
export interface SessionSandbox {
  release(input: ReleaseInput): Promise<unknown>;
  purgeSessionSnapshot?(target: { userId: string; workspaceId: string; sessionId: string }): Promise<void>;
}

/**
 * End the execution side of a product session before its COS row is removed.
 *
 * Order is fixed: release (which syncs L1 while the runtime is still up),
 * then drop the MySQL binding. A broker refusal leaves the binding in place
 * so a retry still finds the same sandbox. `SandboxNotFoundError` means there
 * is nothing to release; the binding is still removed.
 */
export async function closeProductSession(input: {
  userId: string;
  workspaceId?: string;
  sessionId: string;
  broker: SessionSandbox | null;
  runtimeSessions: RuntimeSessionStore;
}): Promise<SessionCloseRefusal | null> {
  if (input.broker) {
    try {
      await input.broker.release({
        sessionId: input.sessionId,
        userId: input.userId,
        reason: "session_closed",
      });
    } catch (error) {
      if (!(error instanceof SandboxNotFoundError)) {
        if (error instanceof SandboxError) {
          return { status: error.httpStatus, error: error.message, code: error.code };
        }
        throw error;
      }
    }
    if (input.workspaceId && input.broker.purgeSessionSnapshot) {
      await input.broker.purgeSessionSnapshot({
        userId: input.userId,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
    }
  }
  await input.runtimeSessions.deleteByProductSessionId(input.sessionId);
  return null;
}
