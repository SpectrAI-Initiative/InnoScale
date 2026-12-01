import { describe, expect, it } from "vitest";
import { readSse } from "./sse";

function stream(...pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      controller.close();
    },
  });
}

async function collect(body: ReadableStream<Uint8Array>) {
  const messages = [];
  for await (const message of readSse(body)) messages.push(message);
  return messages;
}

describe("readSse", () => {
  it("reassembles events that are split across chunks", async () => {
    const messages = await collect(stream('data: {"a":', "1}\n", "\ndata: two\n\n"));

    expect(messages).toEqual([{ event: undefined, id: undefined, data: '{"a":1}' }, { event: undefined, id: undefined, data: "two" }]);
  });

  it("accepts CRLF line endings and ignores comments", async () => {
    const messages = await collect(stream(": heartbeat\r\n\r\nevent: message\r\nid: 7\r\ndata: x\r\n\r\n"));

    expect(messages).toEqual([{ event: "message", id: "7", data: "x" }]);
  });

  it("joins multi-line data fields", async () => {
    const messages = await collect(stream("data: line1\ndata: line2\n\n"));

    expect(messages).toEqual([{ event: undefined, id: undefined, data: "line1\nline2" }]);
  });

  it("passes the terminal marker through as data", async () => {
    const messages = await collect(stream("data: [DONE]\n\n"));

    expect(messages.map((message) => message.data)).toEqual(["[DONE]"]);
  });
});
