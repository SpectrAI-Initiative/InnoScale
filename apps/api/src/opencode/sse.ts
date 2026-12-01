/**
 * Minimal Server-Sent Events reader for a fetch response body.
 * Handles CRLF/LF line endings, comments and multi-line data fields.
 */
export interface SseMessage {
  event?: string;
  id?: string;
  data: string;
}

const EVENT_BOUNDARY = /\r\n\r\n|\n\n|\r\r/;

export async function* readSse(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel();
        return;
      }
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let match = EVENT_BOUNDARY.exec(buffer);
      while (match) {
        const raw = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const message = parseEvent(raw);
        if (message) yield message;
        match = EVENT_BOUNDARY.exec(buffer);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseEvent(raw: string): SseMessage | null {
  let event: string | undefined;
  let id: string | undefined;
  const data: string[] = [];

  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (line === "" || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") event = value;
    else if (field === "id") id = value;
    else if (field === "data") data.push(value);
  }

  if (data.length === 0) return null;
  return { event, id, data: data.join("\n") };
}
