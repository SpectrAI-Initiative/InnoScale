import { scopeKey } from "@/lib/hooks/use-storage-scope";

const MAX_DRAFTS = 50;

export function draftStorageKey(scope: string, workspaceId: string, sessionId: string): string {
  return scopeKey(scope || "anonymous", `agent-draft:${workspaceId}:${sessionId}`);
}

function draftIndexKey(scope: string): string {
  return scopeKey(scope || "anonymous", "agent-draft-index");
}

function readIndex(scope: string): string[] {
  try {
    const raw = window.localStorage.getItem(draftIndexKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function writeIndex(scope: string, keys: string[]): void {
  try {
    if (keys.length === 0) window.localStorage.removeItem(draftIndexKey(scope));
    else window.localStorage.setItem(draftIndexKey(scope), JSON.stringify(keys));
  } catch {
    /* ignore storage quota / privacy mode */
  }
}

export function readSessionDraft(scope: string | null | undefined, workspaceId: string, sessionId: string): string {
  if (typeof window === "undefined" || !workspaceId || !sessionId) return "";
  try {
    return window.localStorage.getItem(draftStorageKey(scope || "anonymous", workspaceId, sessionId)) ?? "";
  } catch {
    return "";
  }
}

export function writeSessionDraft(
  scope: string | null | undefined,
  workspaceId: string,
  sessionId: string,
  text: string,
): void {
  if (typeof window === "undefined" || !workspaceId || !sessionId) return;
  const resolvedScope = scope || "anonymous";
  const key = draftStorageKey(resolvedScope, workspaceId, sessionId);
  try {
    if (!text) {
      window.localStorage.removeItem(key);
      const next = readIndex(resolvedScope).filter((item) => item !== key);
      writeIndex(resolvedScope, next);
      return;
    }
    window.localStorage.setItem(key, text);
    const next = readIndex(resolvedScope).filter((item) => item !== key);
    next.push(key);
    while (next.length > MAX_DRAFTS) {
      const oldest = next.shift();
      if (oldest) window.localStorage.removeItem(oldest);
    }
    writeIndex(resolvedScope, next);
  } catch {
    /* ignore storage quota / privacy mode */
  }
}

export function clearSessionDraft(scope: string | null | undefined, workspaceId: string, sessionId: string): void {
  writeSessionDraft(scope, workspaceId, sessionId, "");
}
