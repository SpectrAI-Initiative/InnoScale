import type { AgentHistoryStore, OpenCodeTranscriptSnapshot } from "@/lib/storage/agent-history";
import { basicAuth } from "../gateway/upstream";
import type { RuntimeSessionStore } from "../runtime-sessions";

export interface SyncSandboxTranscriptLogger {
  warn(message: string, detail?: Record<string, unknown>): void;
}

export interface L1SyncCursorStore {
  get(sandboxId: string, opencodeSessionId: string): string | null;
  set(sandboxId: string, opencodeSessionId: string, cursor: string | null): void;
  clear(sandboxId: string): void;
}

/**
 * In-process cursor cache remembering the starting cursor of the latest page
 * synced for `(sandboxId, opencodeSessionId)`. Avoids re-fetching settled
 * earlier pages on repeated mid-turn/idle L1 syncs while still re-reading the
 * active tail page so updated assistant parts are always captured.
 */
export function createL1SyncCursorCache(maxEntries = 500): L1SyncCursorStore {
  const map = new Map<string, string | null>();
  const keyOf = (sandboxId: string, opencodeSessionId: string) => `${sandboxId}\0${opencodeSessionId}`;
  return {
    get(sandboxId, opencodeSessionId) {
      return map.get(keyOf(sandboxId, opencodeSessionId)) ?? null;
    },
    set(sandboxId, opencodeSessionId, cursor) {
      const key = keyOf(sandboxId, opencodeSessionId);
      map.delete(key);
      map.set(key, cursor);
      while (map.size > maxEntries) {
        const oldest = map.keys().next().value;
        if (!oldest) break;
        map.delete(oldest);
      }
    },
    clear(sandboxId) {
      const prefix = `${sandboxId}\0`;
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    },
  };
}

export interface SyncSandboxTranscriptInput {
  record: {
    id: string;
    sessionId: string;
    endpoint: string | null;
    providerRef?: string | null;
  };
  sessions: Pick<RuntimeSessionStore, "findByProductSessionId">;
  store: Pick<AgentHistoryStore, "putOpenCodeSnapshot">;
  password?: string;
  extraHeaders?: Record<string, string>;
  /** Optional auth-header refresher invoked once when upstream returns 401/403. */
  refreshHeaders?: () => Promise<Record<string, string>>;
  /** Optional incremental cursor cache to avoid full page-1 rescanning on long sessions. */
  cursorStore?: L1SyncCursorStore;
  log?: SyncSandboxTranscriptLogger;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  budgetMs?: number;
  maxPagesPerSession?: number;
  pageLimit?: number;
}

interface MessagePage {
  messages: unknown[];
  nextCursor: string | null;
}

function parseMessagePage(payload: unknown): MessagePage | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as { data?: unknown; cursor?: unknown };
  if (!Array.isArray(obj.data)) return null;
  let nextCursor: string | null = null;
  if (obj.cursor && typeof obj.cursor === "object" && !Array.isArray(obj.cursor)) {
    const next = (obj.cursor as { next?: unknown }).next;
    if (typeof next === "string" && next.length > 0) {
      nextCursor = next;
    }
  }
  return { messages: obj.data, nextCursor };
}

function tagMessage(item: unknown, opencodeSessionId: string): unknown {
  if (item !== null && typeof item === "object" && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    return record.opencodeSessionId === undefined
      ? { ...record, opencodeSessionId }
      : record;
  }
  return item;
}

/**
 * Exports all OpenCode messages from a live sandbox into the product session's
 * COS L1 record (`opencode` field) before the sandbox goes idle or is released.
 */
export async function syncSandboxTranscript(input: SyncSandboxTranscriptInput): Promise<void> {
  const endpoint = input.record.endpoint?.trim();
  if (!endpoint) return;

  const binding = await input.sessions.findByProductSessionId(input.record.sessionId);
  if (!binding || binding.opencodeSessionIds.length === 0) return;

  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());
  const budgetMs = input.budgetMs ?? 20_000;
  const maxPagesPerSession = input.maxPagesPerSession ?? 50;
  const pageLimit = input.pageLimit ?? 200;
  const base = endpoint.replace(/\/+$/, "");
  const deadline = now().getTime() + budgetMs;

  const headers: Record<string, string> = {
    accept: "application/json",
    "x-opencode-directory": encodeURIComponent(binding.directory),
    ...(input.extraHeaders ?? {}),
  };
  if (input.password) {
    headers.authorization = basicAuth(input.password);
  }

  const messages: unknown[] = [];
  const pendingCursors = new Map<string, string | null>();
  let truncated = false;
  let succeededCount = 0;
  let failedCount = 0;

  for (const opencodeSessionId of binding.opencodeSessionIds) {
    let cursor: string | null = input.cursorStore?.get(input.record.id, opencodeSessionId) ?? null;
    let usedCachedCursor = cursor !== null;
    let lastPageStartCursor: string | null = cursor;
    const seenCursors = new Set<string>();
    if (cursor) seenCursors.add(cursor);
    let fetchedFirstPage = false;

    for (let page = 0; page < maxPagesPerSession; page += 1) {
      const remainingMs = deadline - now().getTime();
      if (remainingMs <= 0) {
        truncated = true;
        if (!fetchedFirstPage) failedCount += 1;
        break;
      }

      const dirParam = `location[directory]=${encodeURIComponent(binding.directory)}`;
      const query = cursor === null
        ? `limit=${pageLimit}&order=asc&${dirParam}`
        : `limit=${pageLimit}&cursor=${encodeURIComponent(cursor)}&${dirParam}`;
      const url = `${base}/api/session/${encodeURIComponent(opencodeSessionId)}/message?${query}`;

      let parsedPage: MessagePage | null = null;
      let pageError: unknown = null;
      let authRefreshed = false;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        const remainingAttemptMs = deadline - now().getTime();
        if (remainingAttemptMs <= 0) {
          pageError = new Error("L1 sync budget exceeded");
          break;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), remainingAttemptMs);
        parsedPage = null;
        pageError = null;
        let retryAuth = false;

        try {
          const response = await fetchImpl(url, {
            method: "GET",
            headers,
            signal: controller.signal,
          });
          if ((response.status === 401 || response.status === 403) && !authRefreshed && input.refreshHeaders) {
            authRefreshed = true;
            try {
              const fresh = await input.refreshHeaders();
              Object.assign(headers, fresh);
              retryAuth = true;
            } catch (refreshError) {
              pageError = refreshError instanceof Error ? refreshError : new Error(String(refreshError));
            }
          }
          if (!retryAuth) {
            if (!response.ok) {
              pageError = new Error(`HTTP ${response.status} from ${url}`);
            } else {
              const raw: unknown = await response.json();
              parsedPage = parseMessagePage(raw);
              if (!parsedPage) {
                pageError = new Error(`Invalid message list payload from ${url}`);
              }
            }
          }
        } catch (error) {
          pageError = error;
        } finally {
          clearTimeout(timer);
        }

        if (!retryAuth) break;
      }

      if (pageError || !parsedPage) {
        // If a cached incremental cursor became invalid, fall back to a full page-1 scan once.
        if (usedCachedCursor && !fetchedFirstPage) {
          usedCachedCursor = false;
          cursor = null;
          lastPageStartCursor = null;
          seenCursors.clear();
          input.cursorStore?.set(input.record.id, opencodeSessionId, null);
          page -= 1;
          continue;
        }
        input.log?.warn("failed to fetch opencode session messages", {
          productSessionId: binding.productSessionId,
          opencodeSessionId,
          page,
          error: pageError instanceof Error ? pageError.message : String(pageError),
        });
        if (fetchedFirstPage) {
          truncated = true;
        } else {
          failedCount += 1;
        }
        break;
      }

      fetchedFirstPage = true;
      // OpenCode 2.4 also emits a next cursor on the final non-empty page.
      // The following empty page is a probe, not a safe resume point. The
      // preceding assistant may still receive text, usage or a stop outcome.
      if (parsedPage.messages.length > 0) lastPageStartCursor = cursor;
      for (const item of parsedPage.messages) {
        messages.push(tagMessage(item, opencodeSessionId));
      }

      if (!parsedPage.nextCursor || parsedPage.messages.length === 0) {
        pendingCursors.set(opencodeSessionId, lastPageStartCursor);
        break;
      }
      if (page + 1 >= maxPagesPerSession || seenCursors.has(parsedPage.nextCursor)) {
        truncated = true;
        break;
      }
      seenCursors.add(parsedPage.nextCursor);
      cursor = parsedPage.nextCursor;
    }

    if (fetchedFirstPage) {
      succeededCount += 1;
    }
  }

  if (succeededCount === 0) {
    input.log?.warn("all runtime sessions failed during L1 sync", {
      productSessionId: binding.productSessionId,
      sandboxId: input.record.id,
      failedCount,
    });
    throw new Error(`Failed to export OpenCode transcript for session ${binding.productSessionId}`);
  }

  // Nothing was said: an empty snapshot carries no history and would overwrite
  // whatever COS already holds for this product session (L2).
  if (messages.length === 0) return;

  const snapshot: OpenCodeTranscriptSnapshot = {
    version: 1,
    format: "opencode",
    syncedAt: now().toISOString(),
    messages,
    ...(truncated || failedCount > 0 ? { truncated: true } : {}),
  };

  await input.store.putOpenCodeSnapshot(
    binding.ownerUserId,
    binding.workspaceId,
    binding.productSessionId,
    snapshot,
  );
  // Do not skip pages on retry if writing the snapshot failed.
  for (const [sessionId, cursor] of pendingCursors) {
    input.cursorStore?.set(input.record.id, sessionId, cursor);
  }
}
