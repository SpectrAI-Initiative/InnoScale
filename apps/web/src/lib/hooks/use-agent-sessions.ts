import { useState, useCallback, useEffect, useRef } from "react";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";
import {
  createAgentSession,
  deleteAgentSession,
  fetchAgentSessionList,
  migrateAgentSessions,
  renameAgentSession,
  setActiveAgentSession,
  type AgentSession,
} from "@/lib/agent/agent-history-client";

export type { AgentSession };

const MODES = ["agent", "plan", "ask"] as const;

function sessionsKey(scope: string, workspaceId: string) {
  return scopeKey(scope, `agent-sessions:${workspaceId}`);
}

function activeKey(scope: string, workspaceId: string) {
  return scopeKey(scope, `agent-active-session:${workspaceId}`);
}

/** Key the pre-COS frontend cached UIMessage bodies under. Only read for the one-time upload. */
function messageKey(scope: string, workspaceId: string, sessionId: string) {
  return scopeKey(scope, `agent-messages:${workspaceId}:${sessionId}`);
}

function legacyMessageKey(scope: string, workspaceId: string, mode: string) {
  return scopeKey(scope, `agent-messages:${workspaceId}:${mode}`);
}

function legacySessionModeKey(scope: string, workspaceId: string, sessionId: string, mode: string) {
  return scopeKey(scope, `agent-messages:${workspaceId}:${sessionId}:${mode}`);
}

function readSessions(scope: string, workspaceId: string): AgentSession[] {
  try {
    const raw = localStorage.getItem(sessionsKey(scope, workspaceId));
    if (raw) {
      const parsed = JSON.parse(raw) as AgentSession[];
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    // corrupt data
  }
  return [];
}

function writeSessions(scope: string, workspaceId: string, sessions: AgentSession[]) {
  try {
    localStorage.setItem(sessionsKey(scope, workspaceId), JSON.stringify(sessions));
  } catch {
    // storage full
  }
}

function readActiveId(scope: string, workspaceId: string): string | null {
  try {
    return localStorage.getItem(activeKey(scope, workspaceId));
  } catch {
    return null;
  }
}

function writeActiveId(scope: string, workspaceId: string, id: string) {
  try {
    localStorage.setItem(activeKey(scope, workspaceId), id);
  } catch {
    // storage full
  }
}

function readMessages(scope: string, workspaceId: string, sessionId: string): unknown[] {
  try {
    const raw = localStorage.getItem(messageKey(scope, workspaceId, sessionId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Consolidates older per-mode localStorage keys onto the unified session keys. */
function migrateIfNeeded(scope: string, workspaceId: string): AgentSession[] | null {
  const existing = readSessions(scope, workspaceId);
  if (existing.length > 0) {
    for (const session of existing) {
      const unifiedKey = messageKey(scope, workspaceId, session.id);
      if (localStorage.getItem(unifiedKey)) continue;
      for (const mode of MODES) {
        const oldKey = legacySessionModeKey(scope, workspaceId, session.id, mode);
        const data = localStorage.getItem(oldKey);
        if (data) {
          localStorage.setItem(unifiedKey, data);
          break;
        }
      }
      for (const mode of MODES) {
        try { localStorage.removeItem(legacySessionModeKey(scope, workspaceId, session.id, mode)); } catch { /* ignore */ }
      }
    }
    return null;
  }

  let hasLegacy = false;
  for (const mode of MODES) {
    const oldKey = legacyMessageKey(scope, workspaceId, mode);
    const data = localStorage.getItem(oldKey);
    if (data) {
      hasLegacy = true;
      const newKey = messageKey(scope, workspaceId, "default");
      if (!localStorage.getItem(newKey)) {
        localStorage.setItem(newKey, data);
      }
      localStorage.removeItem(oldKey);
    }
  }

  if (hasLegacy) {
    return [{
      id: "default",
      name: "Agent 1",
      createdAt: new Date().toISOString(),
    }];
  }

  return null;
}

function resolveAndCacheList(
  scope: string | null,
  workspaceId: string,
  sessions: AgentSession[],
  activeSessionId: string,
): string {
  const localActive = scope ? readActiveId(scope, workspaceId) : null;
  const active = sessions.some((session) => session.id === localActive)
    ? localActive!
    : (sessions.some((session) => session.id === activeSessionId) ? activeSessionId : sessions[0]?.id ?? "");
  if (scope) {
    writeSessions(scope, workspaceId, sessions);
    if (active) writeActiveId(scope, workspaceId, active);
  }
  return active;
}

type SessionSnapshot = {
  workspaceId: string;
  sessions: AgentSession[];
  activeSessionId: string;
  hydrated: boolean;
};

/**
 * Session rail for one workspace. COS (L1) is the only authority: every call
 * goes to the server first and the localStorage copy is only a cache of what
 * the server last returned. When the server cannot be reached the cached list
 * is shown and `error` is set so the UI can say so.
 *
 * Mutations do not fall back to local-only sessions: a session without a server
 * record has no runtime mapping and could never be opened.
 */
export function useAgentSessions(workspaceId: string) {
  const { scope, ready } = useStorageScope();
  const [snapshot, setSnapshot] = useState<SessionSnapshot>(() => ({
    workspaceId,
    sessions: [],
    activeSessionId: "",
    hydrated: false,
  }));
  // A load failure belongs to the workspace it happened in, so switching workspaces shows none.
  const [failure, setFailure] = useState<{ workspaceId: string; message: string } | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const hydrateGen = useRef(0);
  const refreshGen = useRef(0);
  const currentWorkspaceIdRef = useRef(workspaceId);
  currentWorkspaceIdRef.current = workspaceId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Cross-tab session list sync (U38 / U72): when another tab creates, renames,
  // or deletes a session in this workspace, update the rail immediately and
  // leave a deleted session smoothly instead of stranding this tab on 403.
  useEffect(() => {
    if (!ready || !scope) return;
    const key = sessionsKey(scope, workspaceId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== key || !event.newValue) return;
      try {
        const parsed = JSON.parse(event.newValue) as AgentSession[];
        if (!Array.isArray(parsed)) return;
        setSnapshot((prev) => {
          if (prev.workspaceId !== workspaceId) return prev;
          const stillExists = parsed.some((s) => s.id === prev.activeSessionId);
          return {
            workspaceId,
            sessions: parsed,
            activeSessionId: stillExists ? prev.activeSessionId : (parsed[0]?.id ?? ""),
            hydrated: prev.hydrated,
          };
        });
      } catch {
        // ignore malformed storage payload
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [ready, scope, workspaceId]);

  const applyForWorkspace = useCallback(
    (
      targetWorkspaceId: string,
      nextSessions: AgentSession[],
      preferredActiveId: string,
      mode: "cache" | "created" | "sync" = "sync",
    ) => {
      const active = resolveAndCacheList(scope, targetWorkspaceId, nextSessions, preferredActiveId);
      // Background renames or late-resolving mutations from a previous workspace
      // update that workspace's cache only and never overwrite the currently viewed one.
      if (mountedRef.current && currentWorkspaceIdRef.current === targetWorkspaceId) {
        // A promotion refresh, rename or deletion updates the rail, not the
        // conversation selected in this tab. localStorage is shared across tabs.
        ++refreshGen.current;
        setSnapshot((prev) => {
          const keepSelection = mode !== "created" && prev.workspaceId === targetWorkspaceId &&
            prev.hydrated && nextSessions.some(session => session.id === prev.activeSessionId);
          return {
            workspaceId: targetWorkspaceId,
            sessions: nextSessions,
            activeSessionId: keepSelection ? prev.activeSessionId : active,
            hydrated: mode !== "cache",
          };
        });
      }
    },
    [scope],
  );

  useEffect(() => {
    if (!ready || !scope) return;
    const gen = ++hydrateGen.current;
    let cancelled = false;

    void (async () => {
      migrateIfNeeded(scope, workspaceId);
      const localSessions = readSessions(scope, workspaceId);
      // Paint the cached rail immediately so a reload never shows an empty rail
      // while the server round-trip is in flight, while keeping `hydrated: false`
      // until the server confirms the authoritative session list before booting runtime.
      if (localSessions.length > 0) {
        applyForWorkspace(
          workspaceId,
          localSessions,
          readActiveId(scope, workspaceId) ?? localSessions[0].id,
          "cache",
        );
      }
      try {
        let listed = await fetchAgentSessionList(workspaceId);
        if (cancelled || gen !== hydrateGen.current) return;
        const localHasContent = localSessions.some(
          (session) => readMessages(scope, workspaceId, session.id).length > 0,
        );
        // Sessions created before history lived in COS are uploaded once. Only content counts: the local
        // list is also this browser's cache of the server's, and an empty cached entry is no reason to
        // upload (the server keeps its own sessions either way).
        if (listed.migratable && localHasContent) {
          const migrated = await migrateAgentSessions(workspaceId, {
            sessions: localSessions.map((session) => ({
              ...session,
              messages: readMessages(scope, workspaceId, session.id) as Record<string, unknown>[],
            })),
            activeSessionId: readActiveId(scope, workspaceId) ?? listed.activeSessionId,
          });
          if (cancelled || gen !== hydrateGen.current) return;
          listed = {
            sessions: migrated.sessions,
            activeSessionId: migrated.activeSessionId,
            migratable: false,
          };
        }
        applyForWorkspace(workspaceId, listed.sessions, listed.activeSessionId);
      } catch (loadError) {
        if (cancelled || gen !== hydrateGen.current) return;
        if (localSessions.length > 0) {
          applyForWorkspace(
            workspaceId,
            localSessions,
            readActiveId(scope, workspaceId) ?? localSessions[0].id,
          );
        }
        setFailure({
          workspaceId,
          message: loadError instanceof Error ? loadError.message : "Failed to load agent sessions",
        });
      } finally {
        if (
          !cancelled &&
          gen === hydrateGen.current &&
          mountedRef.current &&
          currentWorkspaceIdRef.current === workspaceId
        ) {
          setSnapshot((prev) =>
            prev.workspaceId === workspaceId
              ? { ...prev, hydrated: true }
              : { workspaceId, sessions: [], activeSessionId: "", hydrated: true },
          );
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, scope, workspaceId, retryToken, applyForWorkspace]);

  const setActiveSessionId = useCallback(
    (id: string) => {
      if (currentWorkspaceIdRef.current !== workspaceId) return;
      if (scope) writeActiveId(scope, workspaceId, id);
      setSnapshot((prev) =>
        prev.workspaceId === workspaceId
          ? { ...prev, activeSessionId: id }
          : prev,
      );
      void setActiveAgentSession(workspaceId, id).catch(() => {
        // The active marker is a convenience; the next successful load re-syncs it.
      });
    },
    [scope, workspaceId],
  );

  const createSession = useCallback(async (): Promise<AgentSession> => {
    const created = await createAgentSession(workspaceId);
    // POST /agent-sessions already persists activeSessionId in COS; sync the local cache first
    // so resolveAndCacheList selects the new session without triggering a redundant PATCH.
    if (scope) writeActiveId(scope, workspaceId, created.session.id);
    applyForWorkspace(workspaceId, created.sessions, created.session.id, "created");
    return created.session;
  }, [scope, workspaceId, applyForWorkspace]);

  const closeSession = useCallback(
    async (id: string) => {
      const updated = await deleteAgentSession(workspaceId, id);
      if (scope) {
        try { localStorage.removeItem(messageKey(scope, workspaceId, id)); } catch { /* ignore */ }
      }
      applyForWorkspace(workspaceId, updated.sessions, updated.activeSessionId);
    },
    [scope, workspaceId, applyForWorkspace],
  );

  const renameSession = useCallback(
    async (id: string, name: string) => {
      const updated = await renameAgentSession(workspaceId, id, name);
      applyForWorkspace(workspaceId, updated.sessions, updated.activeSessionId);
    },
    [workspaceId, applyForWorkspace],
  );

  const retry = useCallback(() => {
    setFailure(null);
    setRetryToken((token) => token + 1);
  }, []);

  const refresh = useCallback(async () => {
    if (!ready || !scope) return;
    const gen = ++refreshGen.current;
    try {
      const listed = await fetchAgentSessionList(workspaceId);
      // A newer list or successful mutation supersedes this in-flight read.
      if (gen !== refreshGen.current || !mountedRef.current || currentWorkspaceIdRef.current !== workspaceId) return;
      applyForWorkspace(workspaceId, listed.sessions, listed.activeSessionId);
    } catch {
      // Keep current list; polling or manual retry handles transient errors.
    }
  }, [ready, scope, workspaceId, applyForWorkspace]);

  const matching = snapshot.workspaceId === workspaceId;
  const sessions = matching ? snapshot.sessions : [];
  const activeSessionId = matching ? snapshot.activeSessionId : "";
  const hydrated = matching ? snapshot.hydrated : false;
  const error = failure && failure.workspaceId === workspaceId ? failure.message : null;

  return {
    sessions,
    activeSessionId,
    setActiveSessionId,
    createSession,
    closeSession,
    renameSession,
    refresh,
    hydrated,
    /** Set when the session list could not be loaded from the server. */
    error,
    retry,
  } as const;
}
