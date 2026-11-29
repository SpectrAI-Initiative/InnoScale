import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import {
  mergeMessageLists,
  messagesEqual,
  sanitizeStoredMessages,
} from "./sanitize-agent-messages";

function textMessage(id: string, role: UIMessage["role"], text: string): UIMessage {
  return { id, role, parts: [{ type: "text", text }] };
}

describe("sanitizeStoredMessages", () => {
  it("drops empty-id assistant duplicates and keeps richer same-id payload", () => {
    const messages = [
      { id: "", role: "assistant", parts: [{ type: "text", text: "ghost" }] },
      textMessage("a1", "assistant", "hi"),
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "hello there" }] },
      textMessage("u1", "user", "hey"),
    ] as UIMessage[];
    expect(sanitizeStoredMessages(messages)).toEqual([
      textMessage("a1", "assistant", "hello there"),
      textMessage("u1", "user", "hey"),
    ]);
  });
});

describe("mergeMessageLists", () => {
  it("keeps primary order and appends new secondary ids", () => {
    const primary = [textMessage("u1", "user", "q"), textMessage("a1", "assistant", "short")];
    const secondary = [
      textMessage("a1", "assistant", "a much longer assistant reply"),
      textMessage("u2", "user", "follow up"),
    ];
    expect(mergeMessageLists(primary, secondary)).toEqual([
      textMessage("u1", "user", "q"),
      textMessage("a1", "assistant", "a much longer assistant reply"),
      textMessage("u2", "user", "follow up"),
    ]);
  });
});

describe("messagesEqual", () => {
  it("compares sanitized payloads", () => {
    const left = [textMessage("u1", "user", "q"), { id: "", role: "assistant", parts: [] } as UIMessage];
    const right = [textMessage("u1", "user", "q")];
    expect(messagesEqual(left, right)).toBe(true);
  });
});
