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

  it("refreshes a promoted queue entry without following another tab's selection", async () => {
    const list = vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    vi.spyOn(history, "setActiveAgentSession").mockResolvedValue(undefined);
    const a = renderHook(() => useAgentSessions("ws-1"));
    const b = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(a.result.current.hydrated && b.result.current.hydrated).toBe(true));
    act(() => b.result.current.setActiveSessionId("ses-b"));
    list.mockResolvedValue({ ...serverList("ses-b"), sessions: [sessionA, { ...sessionB, name: "Running" }] });
    await act(async () => { await Promise.all([a.result.current.refresh(), b.result.current.refresh()]); });
    expect(a.result.current.sessions[1].name).toBe("Running");
    expect(a.result.current.activeSessionId).toBe("ses-a");
    expect(b.result.current.activeSessionId).toBe("ses-b");
    expect(localStorage.getItem("ib:u:user-1:agent-active-session:ws-1")).toBe("ses-b");
    list.mockResolvedValue({ ...serverList("ses-b"), sessions: [sessionB] });
    await act(async () => { await a.result.current.refresh(); });
    expect(a.result.current.activeSessionId).toBe("ses-b");
  });

  it("does not undo creation when an earlier queue refresh arrives late", async () => {
    const list = vi.spyOn(history, "fetchAgentSessionList").mockResolvedValue(serverList());
    const { result } = renderHook(() => useAgentSessions("ws-1"));
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    const delayed = Promise.withResolvers<ReturnType<typeof serverList>>();
    list.mockReturnValueOnce(delayed.promise);
    const refresh = result.current.refresh();
    const c = { ...sessionA, id: "ses-c", name: "New" };
    vi.spyOn(history, "createAgentSession").mockResolvedValue({
      session: c, sessions: [sessionA, sessionB, c], activeSessionId: c.id,
    });
    await act(async () => { await result.current.createSession(); });
    await act(async () => { delayed.resolve(serverList()); await refresh; });
    expect(result.current.activeSessionId).toBe(c.id);
    expect(result.current.sessions.map(s => s.id)).toContain(c.id);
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

  it("immediately resets sessions and activeSessionId when switching workspaces", async () => {
    const ws2Session = { id: "ses-2", name: "WS2 Agent", createdAt: "2026-11-05T00:00:00.000Z" };
    let resolveWs2!: (value: { sessions: typeof ws2Session[]; activeSessionId: string; migratable: false }) => void;
    const ws2Promise = new Promise<{ sessions: typeof ws2Session[]; activeSessionId: string; migratable: false }>((res) => {
      resolveWs2 = res;
    });

    vi.spyOn(history, "fetchAgentSessionList").mockImplementation((wsId) => {
      if (wsId === "ws-1") return Promise.resolve(serverList("ses-a"));
      return ws2Promise;
    });

    const { result, rerender } = renderHook(({ workspaceId }) => useAgentSessions(workspaceId), {
      initialProps: { workspaceId: "ws-1" },
    });
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.activeSessionId).toBe("ses-a");

    // Switching workspace synchronously drops ws-1 sessions before ws-2 resolves.
    rerender({ workspaceId: "ws-2" });
    expect(result.current.hydrated).toBe(false);
    expect(result.current.sessions).toEqual([]);
    expect(result.current.activeSessionId).toBe("");

    await act(async () => {
      resolveWs2({ sessions: [ws2Session], activeSessionId: "ses-2", migratable: false });
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.sessions.map((s) => s.id)).toEqual(["ses-2"]);
    expect(result.current.activeSessionId).toBe("ses-2");
  });

  it("does not let a late rename from a previous workspace overwrite the current workspace state", async () => {
    const ws2Session = { id: "ses-2", name: "WS2 Agent", createdAt: "2026-11-05T00:00:00.000Z" };
    vi.spyOn(history, "fetchAgentSessionList").mockImplementation(async (wsId) => {
      if (wsId === "ws-1") return serverList("ses-a");
      return { sessions: [ws2Session], activeSessionId: "ses-2", migratable: false };
    });

    let resolveRename!: (value: {
      session: { id: string; name: string; createdAt: string };
      sessions: { id: string; name: string; createdAt: string }[];
      activeSessionId: string;
    }) => void;
    vi.spyOn(history, "renameAgentSession").mockImplementation(
      () => new Promise((res) => { resolveRename = res; }),
    );

    const { result, rerender } = renderHook(({ workspaceId }) => useAgentSessions(workspaceId), {
      initialProps: { workspaceId: "ws-1" },
    });
    await waitFor(() => expect(result.current.hydrated).toBe(true));

    const renameFromWs1 = result.current.renameSession;
    let pendingRename!: Promise<void>;
    act(() => {
      pendingRename = renameFromWs1("ses-a", "Renamed in WS1");
    });

    rerender({ workspaceId: "ws-2" });
    await waitFor(() => expect(result.current.hydrated).toBe(true));
    expect(result.current.sessions.map((s) => s.id)).toEqual(["ses-2"]);

    await act(async () => {
      resolveRename({
        session: { id: "ses-a", name: "Renamed in WS1", createdAt: sessionA.createdAt },
        sessions: [{ id: "ses-a", name: "Renamed in WS1", createdAt: sessionA.createdAt }, sessionB],
        activeSessionId: "ses-a",
      });
      await pendingRename;
    });

    // Current workspace (ws-2) stays intact, while ws-1's own cache receives the update.
    expect(result.current.sessions.map((s) => s.id)).toEqual(["ses-2"]);
    expect(result.current.activeSessionId).toBe("ses-2");
    expect(JSON.parse(localStorage.getItem("ib:u:user-1:agent-sessions:ws-1") ?? "[]")[0]?.name).toBe("Renamed in WS1");
  });
});
