"use client";

import { useState, useCallback, useEffect, useRef } from "react";
import { nanoid } from "nanoid";
import { seedAgentSessions } from "@/lib/demo-seed";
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
import type { UIMessage } from "ai";

export type { AgentSession };

const MODES = ["agent", "plan", "ask"] as const;

function sessionsKey(scope: string, workspaceId: string) {
  return scopeKey(scope, `agent-sessions:${workspaceId}`);
}

function activeKey(scope: string, workspaceId: string) {
  return scopeKey(scope, `agent-active-session:${workspaceId}`);
}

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
    if (raw) return JSON.parse(raw) as AgentSession[];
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

function readMessages(scope: string, workspaceId: string, sessionId: string): UIMessage[] {
  try {
    const raw = localStorage.getItem(messageKey(scope, workspaceId, sessionId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as UIMessage[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function nextName(sessions: AgentSession[]): string {
  let hasBase = false;
  let max = 0;
  for (const session of sessions) {
    if (session.name === "新对话") {
      hasBase = true;
      continue;
    }
    const match = session.name.match(/^新对话(\d+)$/);
    if (match) max = Math.max(max, parseInt(match[1], 10));
  }
  if (!hasBase) return "新对话";
  return `新对话${max + 1}`;
}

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
      name: "新对话",
      createdAt: new Date().toISOString(),
    }];
  }

  return null;
}

function applyList(
  scope: string,
  workspaceId: string,
  sessions: AgentSession[],
  activeSessionId: string,
  setSessionsState: (sessions: AgentSession[]) => void,
  setActiveSessionIdState: (id: string) => void,
) {
  const localActive = readActiveId(scope, workspaceId);
  const active = sessions.some((session) => session.id === localActive)
    ? localActive!
    : (sessions.some((session) => session.id === activeSessionId) ? activeSessionId : sessions[0]?.id ?? "");
  writeSessions(scope, workspaceId, sessions);
  if (active) writeActiveId(scope, workspaceId, active);
  setSessionsState(sessions);
  setActiveSessionIdState(active);
}

export function useAgentSessions(workspaceId: string) {
  const { scope, ready, isAuthDisabled } = useStorageScope();
  const [sessions, setSessionsState] = useState<AgentSession[]>([]);
  const [activeSessionId, setActiveSessionIdState] = useState<string>("");
  const [hydrated, setHydrated] = useState(false);
  const hydrateGen = useRef(0);

  useEffect(() => {
    if (!ready || !scope) return;
    const gen = ++hydrateGen.current;
    let cancelled = false;

    const fallbackLocal = () => {
      const migrated = migrateIfNeeded(scope, workspaceId);
      const seeded = isAuthDisabled ? seedAgentSessions(scope, workspaceId) : null;
      let loaded = seeded ?? migrated ?? readSessions(scope, workspaceId);
      if (loaded.length === 0) {
        loaded = [{
          id: nanoid(),
          name: "新对话",
          createdAt: new Date().toISOString(),
        }];
      }
      applyList(scope, workspaceId, loaded, loaded[0].id, setSessionsState, setActiveSessionIdState);
    };

    const collectLocalForMigrate = (localSessions: AgentSession[]) =>
      localSessions.map((session) => ({
        ...session,
        messages: readMessages(scope, workspaceId, session.id),
      }));

    void (async () => {
      migrateIfNeeded(scope, workspaceId);
      if (isAuthDisabled) seedAgentSessions(scope, workspaceId);
      const localSessions = readSessions(scope, workspaceId);
      try {
        let listed = await fetchAgentSessionList(workspaceId);
        if (cancelled || gen !== hydrateGen.current) return;
        const localHasContent = collectLocalForMigrate(localSessions).some(
          (session) => session.messages.length > 0,
        );
        if (listed.migratable && (localHasContent || localSessions.length > 0)) {
          const migrated = await migrateAgentSessions(workspaceId, {
            sessions: collectLocalForMigrate(
              localSessions.length > 0 ? localSessions : listed.sessions,
            ),
            activeSessionId: readActiveId(scope, workspaceId) ?? listed.activeSessionId,
          });
          if (cancelled || gen !== hydrateGen.current) return;
          listed = {
            sessions: migrated.sessions,
            activeSessionId: migrated.activeSessionId,
            migratable: false,
          };
        }
        applyList(
          scope,
          workspaceId,
          listed.sessions,
          listed.activeSessionId,
          setSessionsState,
          setActiveSessionIdState,
        );
      } catch {
        if (cancelled || gen !== hydrateGen.current) return;
        fallbackLocal();
      } finally {
        if (!cancelled && gen === hydrateGen.current) setHydrated(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [ready, scope, workspaceId, isAuthDisabled]);

  const setActiveSessionId = useCallback(
    (id: string) => {
      setActiveSessionIdState(id);
      if (scope) writeActiveId(scope, workspaceId, id);
      void setActiveAgentSession(workspaceId, id);
    },
    [scope, workspaceId],
  );

  const createSession = useCallback(async (): Promise<AgentSession> => {
    try {
      const created = await createAgentSession(workspaceId);
      if (scope) {
        applyList(
          scope,
          workspaceId,
          created.sessions,
          created.session.id,
          setSessionsState,
          setActiveSessionIdState,
        );
      } else {
        setSessionsState(created.sessions);
        setActiveSessionIdState(created.session.id);
      }
      return created.session;
    } catch {
      const current = scope ? readSessions(scope, workspaceId) : sessions;
      const session: AgentSession = {
        id: nanoid(),
        name: nextName(current),
        createdAt: new Date().toISOString(),
      };
      const updated = [...current, session];
      if (scope) {
        writeSessions(scope, workspaceId, updated);
        writeActiveId(scope, workspaceId, session.id);
      }
      setSessionsState(updated);
      setActiveSessionIdState(session.id);
      return session;
    }
  }, [scope, workspaceId, sessions]);

  const closeSession = useCallback(
    async (id: string) => {
      try {
        const updated = await deleteAgentSession(workspaceId, id);
        if (scope) {
          try { localStorage.removeItem(messageKey(scope, workspaceId, id)); } catch { /* ignore */ }
          applyList(
            scope,
            workspaceId,
            updated.sessions,
            updated.activeSessionId,
            setSessionsState,
            setActiveSessionIdState,
          );
        } else {
          setSessionsState(updated.sessions);
          setActiveSessionIdState(updated.activeSessionId);
        }
      } catch {
        if (!scope) return;
        const current = readSessions(scope, workspaceId);
        if (current.length <= 1) return;
        try { localStorage.removeItem(messageKey(scope, workspaceId, id)); } catch { /* ignore */ }
        const updated = current.filter((session) => session.id !== id);
        writeSessions(scope, workspaceId, updated);
        const currentActive = readActiveId(scope, workspaceId);
        if (currentActive === id) {
          writeActiveId(scope, workspaceId, updated[0].id);
          setActiveSessionIdState(updated[0].id);
        }
        setSessionsState(updated);
      }
    },
    [scope, workspaceId],
  );

  const renameSession = useCallback(
    async (id: string, name: string) => {
      try {
        const updated = await renameAgentSession(workspaceId, id, name);
        if (scope) {
          applyList(
            scope,
            workspaceId,
            updated.sessions,
            updated.activeSessionId,
            setSessionsState,
            setActiveSessionIdState,
          );
        } else {
          setSessionsState(updated.sessions);
        }
      } catch {
        if (!scope) return;
        const current = readSessions(scope, workspaceId);
        const updated = current.map((session) => session.id === id ? { ...session, name } : session);
        writeSessions(scope, workspaceId, updated);
        setSessionsState(updated);
      }
    },
    [scope, workspaceId],
  );

  return {
    sessions,
    activeSessionId,
    setActiveSessionId,
    createSession,
    closeSession,
    renameSession,
    hydrated,
  } as const;
}
