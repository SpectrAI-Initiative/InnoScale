/**
 * Reads one session back through the official API as a snapshot: the session and its messages in the API's own
 * shapes. This is the export method the Runtime line owes the control plane (requirement §7.3, "L1 形状"): what
 * the control plane writes to COS is this JSON. It is what the official App's own "export session" command does
 * (packages/app/src/session/commands/export.ts), so a snapshot opens in the App again through `POST
 * /api/experimental/session/import`; nothing here is InnoScale-specific, and a later pin is read the same way as
 * long as these routes exist.
 *
 * The shape of a message differs between pins: this one sends a user message as `text` and an assistant message
 * with its parts in `content`; an earlier one sent `parts` on both. `messageParts` covers both. Upstream also
 * serves `GET /api/experimental/session/<id>/export` with `{ info, messages }`; it is marked experimental.
 */
export async function exportSession(client, sessionId) {
  const session = await client.request("GET", `/api/session/${sessionId}`);
  if (session.status !== 200) throw new Error(`GET /api/session/${sessionId} answered ${session.status}`);
  const messages = [];
  let cursor;
  do {
    // The cursor must not be combined with order: the API answers 400 to both at once.
    const query = cursor ? `limit=200&cursor=${encodeURIComponent(cursor)}` : "limit=200&order=asc";
    const page = await client.request("GET", `/api/session/${sessionId}/message?${query}`);
    if (page.status !== 200) throw new Error(`listing the messages answered ${page.status}: ${JSON.stringify(page.data)}`);
    messages.push(...page.data.data);
    cursor = page.data.cursor?.next ?? undefined;
  } while (cursor);
  return { exportedAt: new Date().toISOString(), session: session.data.data, messages };
}

/** The parts of one message as the API sends it; empty for the kinds that have none (idle, shell, system...). */
export function messageParts(message) {
  if (Array.isArray(message.parts)) return message.parts;
  return Array.isArray(message.content) ? message.content : [];
}
