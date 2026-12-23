import { describe, expect, it, vi } from "vitest";
import { SandboxCheckpointError, SandboxNotFoundError } from "../broker/errors";
import type { RuntimeSession } from "../runtime-sessions";
import { closeProductSession } from "./close-session";

function binding(productSessionId: string): RuntimeSession {
  return {
    id: "bind-1",
    productSessionId,
    controlPlane: "test",
    workspaceId: "ws-1",
    ownerUserId: "alice",
    runtime: "opencode",
    directory: "/research/alice",
    sandboxId: "sbx-1",
    opencodeSessionIds: ["ses_oc"],
    runtimePin: "v2.4.3",
    l2CheckpointKey: null,
    state: "ready",
  };
}

function store() {
  const rows = new Map<string, RuntimeSession>([["ses_drop", binding("ses_drop")]]);
  return {
    controlPlane: "test",
    rows,
    async findByProductSessionId(id: string) {
      return rows.get(id) ?? null;
    },
    async bind() {
      throw new Error("not used");
    },
    async updateSessionIds() {
      throw new Error("not used");
    },
    async deleteByProductSessionId(id: string) {
      rows.delete(id);
    },
    async deleteByWorkspaceId(workspaceId: string) {
      for (const [key, row] of rows) {
        if (row.workspaceId === workspaceId) rows.delete(key);
      }
    },
  };
}

describe("closeProductSession", () => {
  it("frees the checkpoint of a session whose sandbox was already released", async () => {
    const sessions = store();
    const forgetSessionCheckpoint = vi.fn(async () => undefined);
    const release = vi.fn(async () => {
      throw new SandboxNotFoundError("gone");
    });

    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: { release, forgetSessionCheckpoint },
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();

    expect(forgetSessionCheckpoint).toHaveBeenCalledWith({
      userId: "alice",
      workspaceId: "ws-1",
      sessionId: "ses_drop",
    });
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });

  it("still closes the session when freeing the orphaned checkpoint throws", async () => {
    const sessions = store();
    const release = vi.fn(async () => {
      throw new SandboxNotFoundError("gone");
    });
    const forgetSessionCheckpoint = vi.fn(async () => {
      throw new Error("ags down");
    });

    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: { release, forgetSessionCheckpoint },
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });

  it("releases with session_closed and drops the binding", async () => {
    const sessions = store();
    const release = vi.fn(async () => ({ status: "terminated" }));
    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: { release },
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();
    expect(release).toHaveBeenCalledWith({
      sessionId: "ses_drop",
      userId: "alice",
      reason: "session_closed",
    });
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });

  it("drops the binding when the session never had a sandbox", async () => {
    const sessions = store();
    const release = vi.fn(async () => {
      throw new SandboxNotFoundError();
    });
    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: { release },
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });

  it("keeps the binding when the checkpoint gate refuses the release", async () => {
    const sessions = store();
    const release = vi.fn(async () => {
      throw new SandboxCheckpointError("cos down");
    });
    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: { release },
        runtimeSessions: sessions,
      }),
    ).resolves.toMatchObject({ status: 409, code: "sandbox_checkpoint_failed" });
    expect(sessions.rows.has("ses_drop")).toBe(true);
  });

  it("still drops the binding when no broker is configured", async () => {
    const sessions = store();
    await expect(
      closeProductSession({
        userId: "alice",
        sessionId: "ses_drop",
        broker: null,
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });

  it("U59: purges leftover cloud snapshots when closing an already-cold session", async () => {
    const sessions = store();
    const release = vi.fn(async () => {
      throw new SandboxNotFoundError();
    });
    const purgeSessionSnapshot = vi.fn(async () => {});
    await expect(
      closeProductSession({
        userId: "alice",
        workspaceId: "ws-1",
        sessionId: "ses_drop",
        broker: { release, purgeSessionSnapshot },
        runtimeSessions: sessions,
      }),
    ).resolves.toBeNull();
    expect(purgeSessionSnapshot).toHaveBeenCalledWith({
      userId: "alice",
      workspaceId: "ws-1",
      sessionId: "ses_drop",
    });
    expect(sessions.rows.has("ses_drop")).toBe(false);
  });
});
