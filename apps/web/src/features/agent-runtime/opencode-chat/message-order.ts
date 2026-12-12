/** Minimal message shape needed to orient a transcript for display. */
export type OrderableMessage = {
  id: string;
  role: "user" | "assistant";
  /** Epoch ms. `0` / missing means unknown. */
  time: number;
};

function hasTime(message: OrderableMessage): boolean {
  return Number.isFinite(message.time) && message.time > 0;
}

/**
 * Whether the list is newest-first while still alternating Q/A correctly.
 *
 * The bug we keep seeing is only direction (newest at top vs bottom). Pairing
 * is already right — never re-sort by role or timestamp, only reverse once.
 */
export function isNewestFirst(messages: readonly OrderableMessage[]): boolean {
  if (messages.length < 2) return false;
  const first = messages[0];
  const last = messages[messages.length - 1];
  if (hasTime(first) && hasTime(last) && first.time !== last.time) {
    return first.time > last.time;
  }
  // Newest-first with intact alternation: starts on the latest assistant reply
  // and ends on the earliest user turn (… A2, U2, A1, U1).
  return first.role === "assistant" && last.role === "user";
}

/**
 * Chronological display order (oldest at top). Preserves U/A alternation:
 * reverse the whole list when it is newest-first; otherwise leave it alone.
 */
export function toDisplayOrder<T extends OrderableMessage>(messages: T[]): T[] {
  return isNewestFirst(messages) ? [...messages].reverse() : [...messages];
}

function isEphemeralId(id: string): boolean {
  return id.startsWith("local-") || id.startsWith("thinking-");
}

/**
 * Merge a Gateway/COS poll into the on-screen transcript.
 *
 * Cold echo seeds the UI from COS while the live OpenCode session may still be
 * empty or only hold turns sent after restore. A later poll that returns only
 * those new rows must NOT replace the longer seeded history — keep prior rows
 * the API does not include, then append the API list (API wins on same id).
 */
export function mergeApiMessages<T extends OrderableMessage>(
  previous: T[],
  apiMessages: T[],
): T[] {
  if (apiMessages.length === 0) return previous;
  if (previous.length === 0) return toDisplayOrder(apiMessages);

  const apiIds = new Set(apiMessages.map((message) => message.id));
  const persistedPrevious = previous.filter((message) => !isEphemeralId(message.id));
  const apiCoversPrevious = persistedPrevious.every((message) => apiIds.has(message.id));

  // Live OpenCode already has every row we showed (same ids) — trust the API.
  if (apiCoversPrevious) return toDisplayOrder(apiMessages);

  // Typical after COS cold echo + a new prompt: Gateway only has the new turn.
  // Keep seeded rows the API does not include, then append the live window.
  const retained = persistedPrevious.filter((message) => !apiIds.has(message.id));
  return toDisplayOrder([...retained, ...apiMessages]);
}
