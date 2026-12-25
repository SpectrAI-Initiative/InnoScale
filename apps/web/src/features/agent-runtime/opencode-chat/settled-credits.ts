import type { ChatMessage } from "./opencode-chat";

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
  settledBySession: Record<string, number[]>,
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
      if (!msg.usage || msg.usage.credits === chronological[i]) continue;
      if (!next) next = [...viewMessages];
      next[idx] = { ...msg, usage: { ...msg.usage, credits: chronological[i] } };
    }
  }
  return next ?? viewMessages;
}
