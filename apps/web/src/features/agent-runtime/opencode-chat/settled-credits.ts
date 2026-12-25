import type { ChatMessage } from "./opencode-chat";

type UsageRow = { credits?: number; tokens?: number; sessionId?: string };
type SettledTurn = { credits: number; tokens?: number };
export type SettledBySession = Record<string, SettledTurn[]>;

export function parseSettledUsageBySession(
  data: { turns?: UsageRow[]; bySession?: Record<string, UsageRow[]> },
  fallbackSessionId?: string,
): SettledBySession {
  const result: SettledBySession = Object.create(null);
  function add(sid: string | undefined, row: UsageRow) {
    if (!sid || typeof row?.credits !== "number" || !Number.isFinite(row.credits)) return;
    const credits = Math.round(row.credits * 10) / 10;
    if (credits <= 0) return;
    const tokens = typeof row.tokens === "number" && Number.isSafeInteger(row.tokens) && row.tokens > 0
      ? row.tokens : undefined;
    (result[sid] ??= []).push({ credits, tokens });
  }
  for (const [sid, rows] of Object.entries(data.bySession ?? {})) {
    if (Array.isArray(rows)) rows.forEach((row) => add(sid, row));
  }
  if (Object.keys(result).length === 0 && Array.isArray(data.turns)) {
    for (const row of data.turns) add(row?.sessionId?.trim() || fallbackSessionId, row);
  }
  return result;
}

/**
 * Overlay authoritative, ledger-settled credits onto completed non-interrupted
 * assistant replies, strictly scoped by `opencodeSessionId` and aligned in
 * chronological order (oldest-to-oldest) inside each OpenCode session.
 *
 * This guarantees that rebuilding a sandbox (which creates a fresh
 * `opencodeSessionId`) can never overwrite historical turns from an earlier
 * sandbox, and an unsettled newest turn keeps its local estimate until its
 * own ledger row arrives.
 */
export function applySettledCreditsBySession(
  viewMessages: ChatMessage[],
  settledBySession: SettledBySession,
  fallbackSessionId?: string,
): ChatMessage[] {
  if (Object.keys(settledBySession).length === 0) return viewMessages;
  const knownSessionIds = new Set(
    viewMessages.map((m) => m.opencodeSessionId).filter((sid): sid is string => Boolean(sid)),
  );
  const canUseFallback =
    Boolean(fallbackSessionId)
    && (knownSessionIds.size === 0 || (knownSessionIds.size === 1 && knownSessionIds.has(fallbackSessionId!)));

  const groups = new Map<string, number[]>();
  viewMessages.forEach((message, index) => {
    if (message.role !== "assistant" || message.interrupted || !message.usage) return;
    const sid = message.opencodeSessionId || (canUseFallback ? fallbackSessionId : undefined);
    if (!sid) return;
    let bucket = groups.get(sid);
    if (!bucket) {
      bucket = [];
      groups.set(sid, bucket);
    }
    bucket.push(index);
  });
  if (groups.size === 0) return viewMessages;

  let next: ChatMessage[] | null = null;
  for (const [sid, indexes] of groups.entries()) {
    const newestFirst = settledBySession[sid];
    if (!newestFirst || newestFirst.length === 0) continue;
    const chronological = [...newestFirst].reverse();
    for (let i = 0; i < indexes.length && i < chronological.length; i += 1) {
      const idx = indexes[i];
      const msg = (next ?? viewMessages)[idx];
      if (!msg.usage) continue;
      // The gateway may count more tokens than the runtime, even when both
      // amounts round to the same credit. Keep each ledger row together.
      const { credits, tokens } = chronological[i];
      const usage = { credits, tokens: tokens ?? msg.usage.tokens, settled: tokens !== undefined };
      if (!next) next = [...viewMessages];
      next[idx] = { ...msg, usage };
    }
  }
  return next ?? viewMessages;
}
