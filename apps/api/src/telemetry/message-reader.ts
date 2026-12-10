import { basicAuth } from "../gateway/upstream";
import type { OpenCodeProjectedMessage } from "./types";

export interface ReadSessionMessagesInput {
  baseUrl: string;
  opencodeSessionId: string;
  directory: string;
  password?: string;
  extraHeaders?: Record<string, string>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  budgetMs?: number;
  maxPages?: number;
  pageLimit?: number;
}

export interface ReadSessionMessagesResult {
  messages: OpenCodeProjectedMessage[];
  truncated: boolean;
}

interface MessagePage {
  messages: OpenCodeProjectedMessage[];
  nextCursor: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProjectedMessage(value: unknown): value is OpenCodeProjectedMessage {
  return isRecord(value) && typeof value.id === "string" && typeof value.type === "string";
}

function parseMessagePage(payload: unknown): MessagePage | null {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return null;
  let nextCursor: string | null = null;
  if (isRecord(payload.cursor) && typeof payload.cursor.next === "string" && payload.cursor.next.length > 0) {
    nextCursor = payload.cursor.next;
  }
  const messages = payload.data.filter(isProjectedMessage);
  return { messages, nextCursor };
}

/**
 * Fetches projected OpenCode messages for one runtime session via
 * `GET /api/session/:id/message`, using the same pagination contract as `l1-sync.ts`.
 */
export async function readSessionMessages(
  input: ReadSessionMessagesInput,
): Promise<ReadSessionMessagesResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? (() => new Date());
  const budgetMs = input.budgetMs ?? 15_000;
  const maxPages = input.maxPages ?? 50;
  const pageLimit = input.pageLimit ?? 200;
  const base = input.baseUrl.replace(/\/+$/, "");
  const deadline = now().getTime() + budgetMs;

  const headers: Record<string, string> = {
    accept: "application/json",
    "x-opencode-directory": encodeURIComponent(input.directory),
    ...(input.extraHeaders ?? {}),
  };
  if (input.password) {
    headers.authorization = basicAuth(input.password);
  }

  const messages: OpenCodeProjectedMessage[] = [];
  let cursor: string | null = null;
  const seenCursors = new Set<string>();
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const remainingMs = deadline - now().getTime();
    if (remainingMs <= 0) {
      truncated = true;
      break;
    }

    const query =
      cursor === null
        ? `limit=${pageLimit}&order=asc`
        : `limit=${pageLimit}&cursor=${encodeURIComponent(cursor)}`;
    const url = `${base}/api/session/${encodeURIComponent(input.opencodeSessionId)}/message?${query}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, remainingMs));

    let parsedPage: MessagePage | null = null;
    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${url}`);
      }
      const raw: unknown = await response.json();
      parsedPage = parseMessagePage(raw);
      if (!parsedPage) {
        throw new Error(`Invalid message list payload from ${url}`);
      }
    } finally {
      clearTimeout(timer);
    }

    messages.push(...parsedPage.messages);

    if (!parsedPage.nextCursor) {
      break;
    }
    if (page + 1 >= maxPages || seenCursors.has(parsedPage.nextCursor)) {
      truncated = true;
      break;
    }
    seenCursors.add(parsedPage.nextCursor);
    cursor = parsedPage.nextCursor;
  }

  return { messages, truncated };
}
