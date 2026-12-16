import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import * as history from "@/lib/agent/agent-history-client";
import { useAgentSessions } from "./use-agent-sessions";

vi.mock("@/lib/hooks/use-storage-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/hooks/use-storage-scope")>();
  return {
    ...actual,
    useStorageScope: () => ({ scope: "u:user-1", ready: true, isAuthDisabled: false }),
  };
});

const sessionA = { id: "ses-a", name: "Agent 1", createdAt: "2026-11-01T00:00:00.000Z" };
const sessionB = { id: "ses-b", name: "Agent 2", createdAt: "2026-11-02T00:00:00.000Z" };

function serverList(activeSessionId = "ses-a") {
  return { sessions: [sessionA, sessionB], activeSessionId, migratable: false };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("useAgentSessions", () => {
  it("takes the session list from the server and selects its active session", async () => {
    const fetchList = vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(result.current.sessions.map((session) => session.id)).toEqual(["ses-a", "ses-b"]);
    expect(result.current.activeSessionId).toBe("ses-a");
    expect(result.current.error).toBeNull();
    expect(fetchList).toHaveBeenCalledWith("ws-1");
  });

  it("keeps the session this browser had selected when it still exists", async () => {
    localStorage.setItem("ib:u:user-1:agent-active-session:ws-1", "ses-b");
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList("ses-a"));

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(result.current.activeSessionId).toBe("ses-b");
  });

  it("uploads pre-COS local sessions once when the server index is still empty", async () => {
    localStorage.setItem(
      "ib:u:user-1:agent-sessions:ws-1",
      JSON.stringify([{ id: "local-1", name: "Local", createdAt: "2026-10-01T00:00:00.000Z" }]),
    );
    localStorage.setItem("ib:u:user-1:agent-messages:ws-1:local-1", JSON.stringify([{ id: "m1", role: "user" }]));
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue({ sessions: [], activeSessionId: "", migratable: true });
    localStorage.setItem("ib:u:user-1:agent-active-session:ws-1", "local-1");
    const migrate = vi.spyOn(history, "migrateAgentSessions").mockResolvedValue({
      ...serverList("ses-b"),
      migratable: false,
      migrated: true,
    });

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(migrate).toHaveBeenCalledWith("ws-1", {
      sessions: [{ id: "local-1", name: "Local", createdAt: "2026-10-01T00:00:00.000Z", messages: [{ id: "m1", role: "user" }] }],
      activeSessionId: "local-1",
    });
    expect(result.current.sessions.map((session) => session.id)).toEqual(["ses-a", "ses-b"]);
  });

  it("does not upload a cached list of empty sessions, even while every server session is empty", async () => {
    // This browser cached the server's list earlier; another browser has since added a session.
    localStorage.setItem("ib:u:user-1:agent-sessions:ws-1", JSON.stringify([sessionA]));
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue({ ...serverList("ses-b"), migratable: true });
    const migrate = vi.spyOn(history, "migrateAgentSessions");

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(migrate).not.toHaveBeenCalled();
    expect(result.current.sessions.map((session) => session.id)).toEqual(["ses-a", "ses-b"]);
  });

  it("does not upload anything when the server already has sessions", async () => {
    localStorage.setItem("ib:u:user-1:agent-sessions:ws-1", JSON.stringify([sessionA]));
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    const migrate = vi.spyOn(history, "migrateAgentSessions");

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(migrate).not.toHaveBeenCalled();
  });

  it("shows the cached list and says so when the server cannot be reached, then retries", async () => {
    localStorage.setItem("ib:u:user-1:agent-sessions:ws-1", JSON.stringify([sessionA, sessionB]));
    localStorage.setItem("ib:u:user-1:agent-active-session:ws-1", "ses-b");
    const fetchList = vi.spyOn(history, "fetchAgentSessionList")
      .mockRejectedValueOnce(new Error("Request failed: /api/workspaces/ws-1/agent-sessions 503"))
      .mockResolvedValue(serverList("ses-a"));

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    expect(result.current.error).toBe("Request failed: /api/workspaces/ws-1/agent-sessions 503");
    expect(result.current.sessions.map((session) => session.id)).toEqual(["ses-a", "ses-b"]);

    act(() => result.current.retry());
    expect(result.current.error).toBeNull();
    await waitFor(() => expect(result.current.error).toBeNull());
    expect(fetchList).toHaveBeenCalledTimes(2);
  });

  it("does not attach a failure to another workspace", async () => {
    vi.spyOn(history, "fetchAgentSessionList").mockRejectedValue(new Error("boom"));
    const { result, rerender } = renderHook(({ workspaceId }) => useAgentSessions(workspaceId), {
      initialProps: { workspaceId: "ws-1" },
    });
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.error).toBe("boom");

    rerender({ workspaceId: "ws-2" });
    expect(result.current.error).toBeNull();
  });

  it("creates the session on the server and returns it for the caller to select", async () => {
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    const create = vi.spyOn(history, "createAgentSession").mockResolvedValue({
      session: { id: "ses-c", name: "Agent 3", createdAt: "2026-11-03T00:00:00.000Z" },
      sessions: [sessionA, sessionB, { id: "ses-c", name: "Agent 3", createdAt: "2026-11-03T00:00:00.000Z" }],
      activeSessionId: "ses-c",
    });

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    let createdId = "";
    await act(async () => {
      createdId = (await result.current.createSession()).id;
    });

    expect(create).toHaveBeenCalledWith("ws-1");
    expect(createdId).toBe("ses-c");
    expect(result.current.sessions.map((session) => session.id)).toContain("ses-c");

    // Selecting is the caller's decision (the workspace shell navigates to the new session).
    act(() => result.current.setActiveSessionId("ses-c"));
    expect(result.current.activeSessionId).toBe("ses-c");
  });

  it("never invents a local-only session when the server refuses", async () => {
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    vi.spyOn(history, "createAgentSession").mockRejectedValue(new Error("Request failed: 500"));

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    await expect(act(async () => result.current.createSession())).rejects.toThrow("Request failed: 500");
    expect(result.current.sessions).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem("ib:u:user-1:agent-sessions:ws-1") ?? "[]")).toHaveLength(2);
  });

  it("surfaces failed renames and deletes instead of changing the local copy", async () => {
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    vi.spyOn(history, "renameAgentSession").mockRejectedValue(new Error("Request failed: 500"));
    vi.spyOn(history, "deleteAgentSession").mockRejectedValue(new Error("Keep at least one session"));

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    await expect(result.current.renameSession("ses-a", "new name")).rejects.toThrow("Request failed: 500");
    await expect(result.current.closeSession("ses-a")).rejects.toThrow("Keep at least one session");
    expect(result.current.sessions[0].name).toBe("Agent 1");
    expect(result.current.sessions).toHaveLength(2);
  });

  it("U40: concurrent create calls make one session, not a burst of empty ones", async () => {
    vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    const newSession = { id: "ses-c", name: "Agent 3", createdAt: "2026-11-03T00:00:00.000Z" };
    let resolveCreate: (value: Awaited<ReturnType<typeof history.createAgentSession>>) => void = () => {};
    const create = vi.spyOn(history, "createAgentSession").mockImplementation(
      () => new Promise((resolve) => { resolveCreate = resolve; }),
    );

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    let first!: Promise<{ id: string }>;
    let second!: Promise<{ id: string }>;
    let third!: Promise<{ id: string }>;
    act(() => {
      first = result.current.createSession();
      second = result.current.createSession();
      third = result.current.createSession();
    });
    expect(create).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCreate({ session: newSession, sessions: [sessionA, sessionB, newSession], activeSessionId: "ses-c" });
      await Promise.all([first, second, third]);
    });
    expect((await first).id).toBe("ses-c");
    expect((await second).id).toBe("ses-c");
    expect((await third).id).toBe("ses-c");
    expect(result.current.sessions).toHaveLength(3);

    // Once the first create settled, the next click creates again.
    create.mockResolvedValueOnce({
      session: { id: "ses-d", name: "Agent 4", createdAt: "2026-11-04T00:00:00.000Z" },
      sessions: [sessionA, sessionB, newSession, { id: "ses-d", name: "Agent 4", createdAt: "2026-11-04T00:00:00.000Z" }],
      activeSessionId: "ses-d",
    });
    await act(async () => {
      await result.current.createSession();
    });
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("U45: never paints another account's cached sessions in this account's rail", async () => {
    // Another account used this browser before: its cache sits under its own scope.
    localStorage.setItem(
      "ib:u:user-other:agent-sessions:ws-1",
      JSON.stringify([{ id: "ses-secret", name: "A-SECRET-45", createdAt: "2026-10-01T00:00:00.000Z" }]),
    );
    localStorage.setItem("ib:u:user-other:agent-active-session:ws-1", "ses-secret");
    let resolveList: (value: ReturnType<typeof serverList>) => void = () => {};
    vi.spyOn(history, "fetchAgentSessionList").mockImplementation(
      () => new Promise((resolve) => { resolveList = resolve; }),
    );

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    // Before the server answers, the rail is empty rather than showing the other account's list.
    expect(result.current.sessions).toEqual([]);
    expect(result.current.activeSessionId).not.toBe("ses-secret");

    await act(async () => {
      resolveList(serverList());
    });
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.sessions.map((session) => session.name)).toEqual(["Agent 1", "Agent 2"]);
    expect(JSON.stringify(result.current.sessions)).not.toContain("A-SECRET-45");
    // The other account's cache is left where it was, under its own scope.
    expect(localStorage.getItem("ib:u:user-other:agent-sessions:ws-1")).toContain("A-SECRET-45");
    expect(localStorage.getItem("ib:u:user-1:agent-sessions:ws-1")).not.toContain("A-SECRET-45");
  });

  it("U56: with no cached list, a COS failure leaves the rail empty with an error, and retry recovers", async () => {
    const fetchList = vi.spyOn(history, "fetchAgentSessionList")
      .mockRejectedValueOnce(new Error("Agent History is unavailable"))
      .mockResolvedValue(serverList());

    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.sessions).toEqual([]);
    expect(result.current.activeSessionId).toBe("");
    expect(result.current.error).toBe("Agent History is unavailable");

    act(() => result.current.retry());
    await waitFor(() => expect(result.current.sessions).toHaveLength(2));
    expect(result.current.error).toBeNull();
    expect(fetchList).toHaveBeenCalledTimes(2);
  });
});
