import type { FastifyBaseLogger } from "fastify";
import type { AgentSessionRecord } from "@/lib/storage/agent-history";
import type { AppDeps, RuntimeTarget } from "../deps";
import { ask, isSuccess, ownHeaders, READ_LIMIT, readBody, targetFor } from "../gateway/upstream";
import type { SessionLauncherLogger } from "../binding/session-launcher";

const DEFAULT_MAX_TURNS = 30;
const DEFAULT_MAX_CHARS = 24_000;
const DEFAULT_MAX_TURN_CHARS = 2_000;
const DEFAULT_PRESERVE_HEAD_TURNS = 2;
const DEFAULT_RESTORE_NOTE_TTL_MS = 30 * 60 * 1_000;

export interface RuntimeRestoreNote {
  opencodeSessionId: string;
  runtimeStatus: "restored" | "rebuilt";
  contextBridged: boolean;
  restoreNotes: string[];
  recordedAt: number;
}

export interface RuntimeRestoreStore {
  set(productSessionId: string, note: RuntimeRestoreNote): void;
  get(productSessionId: string, opencodeSessionId?: string | null): RuntimeRestoreNote | null;
  clear(productSessionId: string): void;
}

export function createRuntimeRestoreStore(ttlMs = DEFAULT_RESTORE_NOTE_TTL_MS): RuntimeRestoreStore {
  const entries = new Map<string, RuntimeRestoreNote>();

  return {
    set(productSessionId, note) {
      entries.set(productSessionId, note);
    },
    get(productSessionId, opencodeSessionId) {
      const note = entries.get(productSessionId);
      if (!note) return null;
      if (Date.now() - note.recordedAt > ttlMs) {
        entries.delete(productSessionId);
        return null;
      }
      if (opencodeSessionId && note.opencodeSessionId !== opencodeSessionId) {
        return null;
      }
      return note;
    },
    clear(productSessionId) {
      entries.delete(productSessionId);
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 16) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 14)}… [truncated]`;
}

function summarizeToolPart(part: Record<string, unknown>): string {
  const state = asRecord(part.state);
  const input = asRecord(state?.input) ?? asRecord(part.input);
  const toolName =
    nonEmptyString(part.tool) ||
    nonEmptyString(part.name) ||
    nonEmptyString(state?.tool) ||
    "tool";
  const detail =
    nonEmptyString(input?.command) ||
    nonEmptyString(input?.path) ||
    nonEmptyString(input?.filePath) ||
    nonEmptyString(input?.url) ||
    nonEmptyString(input?.query) ||
    nonEmptyString(input?.pattern);
  return detail ? `[Tool: ${toolName} (${truncateText(detail, 120)})]` : `[Tool: ${toolName}]`;
}

function extractMessageRole(raw: Record<string, unknown>): "user" | "assistant" | null {
  const info = asRecord(raw.info);
  const declared = raw.role ?? info?.role;
  if (declared === "user" || declared === "assistant") return declared;
  if (raw.type === "user") return "user";
  if (raw.type === "assistant") return "assistant";
  if (typeof raw.text === "string" && !Array.isArray(raw.parts) && !Array.isArray(raw.content)) {
    return "user";
  }
  return null;
}

function extractMessageBody(raw: Record<string, unknown>): string {
  const parts = Array.isArray(raw.parts) ? raw.parts : Array.isArray(raw.content) ? raw.content : null;
  const segments: string[] = [];
  if (parts) {
    for (const item of parts) {
      if (typeof item === "string") {
        const cleaned = item.trim();
        if (cleaned) segments.push(cleaned);
        continue;
      }
      const part = asRecord(item);
      if (!part) continue;
      const type = nonEmptyString(part.type);
      if (type === "reasoning" || type === "thinking") continue;
      if (type === "tool" || type === "tool_use" || type === "tool_call") {
        segments.push(summarizeToolPart(part));
        continue;
      }
      const text = nonEmptyString(part.text);
      if (text) segments.push(text);
    }
  }
  if (segments.length === 0) {
    const direct = nonEmptyString(raw.text);
    if (direct) segments.push(direct);
  }
  return segments.join("\n").trim();
}

/**
 * Formats COS L1 session transcript into a compact chronological prompt block
 * suitable for OpenCode `/instructions/entries/l1_history`. Returns `null`
 * when the session has no prior conversation turns yet (brand-new session).
 */
export function formatCosHistoryForContext(
  record: Pick<AgentSessionRecord, "session" | "messages" | "opencode">,
  options?: { maxChars?: number; maxTurns?: number; maxTurnChars?: number; preserveHeadTurns?: number },
): string | null {
  const maxTurns = options?.maxTurns ?? DEFAULT_MAX_TURNS;
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxTurnChars = options?.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS;
  const preserveHeadTurns = options?.preserveHeadTurns ?? DEFAULT_PRESERVE_HEAD_TURNS;

  const rawList =
    Array.isArray(record.opencode?.messages) && record.opencode.messages.length > 0
      ? record.opencode.messages
      : Array.isArray(record.messages)
        ? record.messages
        : [];
  if (rawList.length === 0) return null;

  const allTurns: Array<{ label: string; text: string }> = [];
  for (const item of rawList) {
    const raw = asRecord(item);
    if (!raw) continue;
    const role = extractMessageRole(raw);
    if (!role) continue;
    const body = extractMessageBody(raw);
    if (!body) continue;
    const label = role === "user" ? "User" : "Assistant";
    allTurns.push({ label, text: truncateText(body, maxTurnChars) });
  }
  if (allTurns.length === 0) return null;

  const header =
    "[Restored Conversation History (L1 Cloud Archive)]\n" +
    "The previous sandbox for this session was rebuilt. Continue seamlessly from this prior transcript (note: unsaved local temporary files in the old sandbox may no longer exist):";
  const omissionMarker = "[... Earlier conversation turns omitted ...]";
  const allLines = allTurns.map((turn) => `${turn.label}: ${turn.text}`);

  // Fast path: everything fits cleanly within both maxTurns and maxChars.
  if (allLines.length <= maxTurns) {
    const full = `${header}\n\n${allLines.join("\n\n")}`;
    if (full.length <= maxChars) return full;
  }

  // Head + Tail preservation: keep the earliest anchor turns (e.g. Round 1
  // research constraints / codenames) up to 25% of the remaining budget, and
  // fill the rest from the most recent turns backwards so neither initial
  // task definitions nor recent reasoning are dropped on long 10+ round threads.
  const baseCost = header.length + 2 + omissionMarker.length + 2;
  const availableBudget = Math.max(200, maxChars - baseCost);
  const headBudget = Math.floor(availableBudget * 0.25);
  const maxHeadCount = Math.min(
    Math.max(0, preserveHeadTurns),
    Math.max(0, maxTurns - 2),
    Math.max(0, allLines.length - 1),
  );

  const headSelected: string[] = [];
  let headUsed = 0;
  for (let i = 0; i < maxHeadCount; i += 1) {
    const line = allLines[i]!;
    const cost = line.length + 2;
    if (headUsed + cost > headBudget) break;
    headSelected.push(line);
    headUsed += cost;
  }

  const tailLimit = Math.max(1, maxTurns - headSelected.length);
  const tailBudget = availableBudget - headUsed;
  const tailReversed: string[] = [];
  let tailUsed = 0;
  const tailStartMin = headSelected.length;

  for (let i = allLines.length - 1; i >= tailStartMin && tailReversed.length < tailLimit; i -= 1) {
    const line = allLines[i]!;
    const cost = line.length + 2;
    if (tailReversed.length > 0 && tailUsed + cost > tailBudget) {
      break;
    }
    const piece =
      tailReversed.length === 0 && tailUsed + cost > tailBudget
        ? truncateText(line, Math.max(160, tailBudget - 2))
        : line;
    tailReversed.push(piece);
    tailUsed += piece.length + 2;
  }

  const tailSelected = tailReversed.reverse();
  const droppedCount = allLines.length - headSelected.length - tailSelected.length;
  const bodyLines =
    droppedCount > 0
      ? [...headSelected, omissionMarker, ...tailSelected]
      : [...headSelected, ...tailSelected];

  return `${header}\n\n${bodyLines.join("\n\n")}`;
}

export async function injectL1ContextToSession(input: {
  runtime: RuntimeTarget;
  directory: string;
  opencodeSessionId: string;
  record: Pick<AgentSessionRecord, "session" | "messages" | "opencode">;
  log: FastifyBaseLogger | SessionLauncherLogger;
}): Promise<boolean> {
  const formatted = formatCosHistoryForContext(input.record);
  if (!formatted) return false;

  const entryPath = `/api/experimental/session/${encodeURIComponent(input.opencodeSessionId)}/instructions/entries/l1_history`;
  try {
    const target = targetFor(input.runtime, entryPath, input.directory);
    const headers = {
      ...ownHeaders(input.runtime, input.directory),
      "content-type": "application/json",
    };
    const body = Buffer.from(JSON.stringify({ value: formatted }));
    const response = await ask(target, "PUT", headers, body);
    const payload = await readBody(response, READ_LIMIT);
    const status = response.statusCode ?? 502;
    if (!isSuccess(status)) {
      input.log.warn(
        {
          status,
          opencodeSessionId: input.opencodeSessionId,
          answer: payload === null ? null : payload.toString("utf8").slice(0, 300),
        },
        "L1 context injection returned non-2xx; continuing without context bridge",
      );
      return false;
    }
    return true;
  } catch (error) {
    input.log.warn(
      { err: error, opencodeSessionId: input.opencodeSessionId },
      "L1 context injection failed; continuing without context bridge",
    );
    return false;
  }
}

export type LoadHistoryRecordFn = AppDeps["loadHistoryRecord"];
