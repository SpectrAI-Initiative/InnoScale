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

function applyList(
  scope: string | null,
  workspaceId: string,
  sessions: AgentSession[],
  activeSessionId: string,
  setSessionsState: (sessions: AgentSession[]) => void,
  setActiveSessionIdState: (id: string) => void,
) {
  const localActive = scope ? readActiveId(scope, workspaceId) : null;
  const active = sessions.some((session) => session.id === localActive)
    ? localActive!
    : (sessions.some((session) => session.id === activeSessionId) ? activeSessionId : sessions[0]?.id ?? "");
  if (scope) {
    writeSessions(scope, workspaceId, sessions);
    if (active) writeActiveId(scope, workspaceId, active);
  }
  setSessionsState(sessions);
  setActiveSessionIdState(active);
}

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
  const [sessions, setSessionsState] = useState<AgentSession[]>([]);
  const [activeSessionId, setActiveSessionIdState] = useState<string>("");
  const [hydrated, setHydrated] = useState(false);
  // A load failure belongs to the workspace it happened in, so switching workspaces shows none.
  const [failure, setFailure] = useState<{ workspaceId: string; message: string } | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const hydrateGen = useRef(0);

  useEffect(() => {
    if (!ready || !scope) return;
    const gen = ++hydrateGen.current;
    let cancelled = false;

    void (async () => {
      migrateIfNeeded(scope, workspaceId);
      const localSessions = readSessions(scope, workspaceId);
      // Paint the cached list immediately so a reload never shows an empty rail
      // while the server round-trip is in flight (the same stale-while-revalidate
      // behaviour SWR gives the Deep Research list). The authoritative server
      // response below replaces or confirms it a moment later.
      if (localSessions.length > 0) {
        applyList(
          scope,
          workspaceId,
          localSessions,
          readActiveId(scope, workspaceId) ?? localSessions[0].id,
          setSessionsState,
          setActiveSessionIdState,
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
        applyList(scope, workspaceId, listed.sessions, listed.activeSessionId, setSessionsState, setActiveSessionIdState);
      } catch (loadError) {
        if (cancelled || gen !== hydrateGen.current) return;
        if (localSessions.length > 0) {
          applyList(
            scope,
            workspaceId,
            localSessions,
            readActiveId(scope, workspaceId) ?? localSessions[0].id,
            setSessionsState,
            setActiveSessionIdState,
          );
        }
        setFailure({
          workspaceId,
          message: loadError instanceof Error ? loadError.message : "Failed to load agent sessions",
        });
      } finally {
        if (!cancelled && gen === hydrateGen.current) setHydrated(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, scope, workspaceId, retryToken]);

  const setActiveSessionId = useCallback(
    (id: string) => {
      setActiveSessionIdState(id);
      if (scope) writeActiveId(scope, workspaceId, id);
      void setActiveAgentSession(workspaceId, id).catch(() => {
        // The active marker is a convenience; the next successful load re-syncs it.
      });
    },
    [scope, workspaceId],
  );

  // One create at a time: a second call while the first is in flight gets the
  // same session instead of making another empty one (U40).
  const createInFlight = useRef<Promise<AgentSession> | null>(null);
  const createSession = useCallback((): Promise<AgentSession> => {
    if (createInFlight.current) return createInFlight.current;
    const pending = (async () => {
      const created = await createAgentSession(workspaceId);
      applyList(scope, workspaceId, created.sessions, created.session.id, setSessionsState, setActiveSessionIdState);
      return created.session;
    })();
    createInFlight.current = pending;
    const release = () => {
      if (createInFlight.current === pending) createInFlight.current = null;
    };
    pending.then(release, release);
    return pending;
  }, [scope, workspaceId]);

  const closeSession = useCallback(
    async (id: string) => {
      const updated = await deleteAgentSession(workspaceId, id);
      if (scope) {
        try { localStorage.removeItem(messageKey(scope, workspaceId, id)); } catch { /* ignore */ }
      }
      applyList(scope, workspaceId, updated.sessions, updated.activeSessionId, setSessionsState, setActiveSessionIdState);
    },
    [scope, workspaceId],
  );

  const renameSession = useCallback(
    async (id: string, name: string) => {
      const updated = await renameAgentSession(workspaceId, id, name);
      applyList(scope, workspaceId, updated.sessions, updated.activeSessionId, setSessionsState, setActiveSessionIdState);
    },
    [scope, workspaceId],
  );

  /** Adopts a session created outside `createSession` (e.g. draft-mode submit) without overriding its active id. */
  const adoptSessions = useCallback(
    (nextSessions: AgentSession[], nextActiveId: string) => {
      if (scope) {
        writeActiveId(scope, workspaceId, nextActiveId);
        writeSessions(scope, workspaceId, nextSessions);
      }
      setSessionsState(nextSessions);
      setActiveSessionIdState(nextActiveId);
      void setActiveAgentSession(workspaceId, nextActiveId).catch(() => {
        // The server session creation already activated it; this only refreshes best-effort.
      });
    },
    [scope, workspaceId],
  );

  const retry = useCallback(() => {
    setFailure(null);
    setRetryToken((token) => token + 1);
  }, []);

  const error = failure && failure.workspaceId === workspaceId ? failure.message : null;

  return {
    sessions,
    activeSessionId,
    setActiveSessionId,
    createSession,
    adoptSessions,
    closeSession,
    renameSession,
    hydrated,
    /** Set when the session list could not be loaded from the server. */
    error,
    retry,
  } as const;
}
