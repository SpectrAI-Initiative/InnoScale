import type { RuntimeSessionStore } from "../runtime-sessions";
import { SandboxError, SandboxNotFoundError } from "../broker/errors";
import type { SandboxQueueStore } from "../broker/queue-store";
import type { CheckpointTarget, ReleaseInput } from "../broker/types";
import type { SessionCloseRefusal } from "./http";

/**
 * What session deletion needs from the Broker: checkpoint, L1 export, then
 * destroy. A missing sandbox is not a failure — the session may never have
 * been continued.
 */
export interface SessionSandbox {
  release(input: ReleaseInput): Promise<unknown>;
  /** Free the checkpoint of a session whose sandbox is already gone. */
  forgetSessionCheckpoint?(target: CheckpointTarget): Promise<void>;
}

/**
 * End the execution side of a product session before its COS row is removed.
 *
 * Order is fixed: cancel any queued wait, release (which syncs L1 while the
 * runtime is still up), then drop the MySQL binding. A broker refusal leaves the
 * binding in place so a retry still finds the same sandbox.
 * `SandboxNotFoundError` means there is nothing to release; the binding is still removed.
 */
export async function closeProductSession(input: {
  userId: string;
  sessionId: string;
  broker: SessionSandbox | null;
  runtimeSessions: RuntimeSessionStore;
  queueStore?: Pick<SandboxQueueStore, "cancelBySession"> | null;
}): Promise<SessionCloseRefusal | null> {
  if (input.queueStore) {
    await input.queueStore.cancelBySession(input.sessionId);
  }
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
      // Nothing to release, but the session may still own a checkpoint: a
      // sandbox released earlier with `user` keeps it so the session can resume.
      // The session is going away now, so that AGS snapshot has to go with it.
      await forgetOrphanedCheckpoint(input);
    }
  }
  await input.runtimeSessions.deleteByProductSessionId(input.sessionId);
  return null;
}

/** Best effort: a checkpoint we fail to free is a quota slot, never a failed close. */
async function forgetOrphanedCheckpoint(input: {
  userId: string;
  sessionId: string;
  broker: SessionSandbox | null;
  runtimeSessions: RuntimeSessionStore;
}): Promise<void> {
  if (!input.broker?.forgetSessionCheckpoint) return;
  try {
    const binding = await input.runtimeSessions.findByProductSessionId(input.sessionId);
    if (!binding) return;
    await input.broker.forgetSessionCheckpoint({
      userId: binding.ownerUserId,
      workspaceId: binding.workspaceId,
      sessionId: input.sessionId,
    });
  } catch {
    // The snapshot stays until the paused-TTL reaper or an operator clears it.
  }
}
