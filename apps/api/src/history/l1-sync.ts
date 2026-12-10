import type { AgentHistoryStore, OpenCodeTranscriptSnapshot } from "@/lib/storage/agent-history";
import { basicAuth } from "../gateway/upstream";
import type { RuntimeSessionStore } from "../runtime-sessions";

export interface SyncSandboxTranscriptLogger {
  warn(message: string, detail?: Record<string, unknown>): void;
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
  let truncated = false;
  let succeededCount = 0;
  let failedCount = 0;

  for (const opencodeSessionId of binding.opencodeSessionIds) {
    let cursor: string | null = null;
    const seenCursors = new Set<string>();
    let fetchedFirstPage = false;

    for (let page = 0; page < maxPagesPerSession; page += 1) {
      const remainingMs = deadline - now().getTime();
      if (remainingMs <= 0) {
        truncated = true;
        if (!fetchedFirstPage) failedCount += 1;
        break;
      }

      const query = cursor === null
        ? `limit=${pageLimit}&order=asc`
        : `limit=${pageLimit}&cursor=${encodeURIComponent(cursor)}`;
      const url = `${base}/api/session/${encodeURIComponent(opencodeSessionId)}/message?${query}`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remainingMs);
      let parsedPage: MessagePage | null = null;
      let pageError: unknown = null;

      try {
        const response = await fetchImpl(url, {
          method: "GET",
          headers,
          signal: controller.signal,
        });
        if (!response.ok) {
          pageError = new Error(`HTTP ${response.status} from ${url}`);
        } else {
          const raw: unknown = await response.json();
          parsedPage = parseMessagePage(raw);
          if (!parsedPage) {
            pageError = new Error(`Invalid message list payload from ${url}`);
          }
        }
      } catch (error) {
        pageError = error;
      } finally {
        clearTimeout(timer);
      }

      if (pageError || !parsedPage) {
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
      for (const item of parsedPage.messages) {
        messages.push(tagMessage(item, opencodeSessionId));
      }

      if (!parsedPage.nextCursor) {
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
}
