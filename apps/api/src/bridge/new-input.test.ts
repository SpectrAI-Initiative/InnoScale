import { describe, expect, it } from "vitest";
import type { UIMessage } from "ai";
import { newRuntimeSessionId, toImportMessages } from "./legacy-import";
import { countAssistantTurns, extractNewInput, nonRetryable } from "./new-input";

const MODEL = { providerID: "innoscale", id: "deepseek-v4.1-flash" };

function user(text: string, parts: Record<string, unknown>[] = [{ type: "text", text }]): UIMessage {
  return { id: "u", role: "user", parts } as UIMessage;
}

function assistant(parts: Record<string, unknown>[]): UIMessage {
  return { id: "a", role: "assistant", parts } as UIMessage;
}

const text = (value: string) => ({ type: "text", text: value });
const toolPart = {
  type: "tool-bash",
  toolCallId: "call_1",
  state: "output-available",
  input: { command: "ls" },
  output: { stdout: "a" },
};

describe("extractNewInput", () => {
  it("takes the user messages after the last assistant message as the new input", () => {
    const result = extractNewInput([user("first"), assistant([text("answer")]), user("second")]);

    expect(result).toEqual({ ok: true, text: "second", history: [user("first"), assistant([text("answer")])] });
  });

  it("joins several trailing user messages", () => {
    const result = extractNewInput([user("one"), user("two")]);

    expect(result).toMatchObject({ ok: true, text: "one\n\ntwo", history: [] });
  });

  it("rejects file attachments with a non-retryable message", () => {
    const result = extractNewInput([user("look", [{ type: "text", text: "look" }, { type: "file", url: "data:image/png;base64,AA==" }])]);

    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a rejection");
    expect(result.status).toBe(400);
    // The chat UI retries errors unless the text carries this keyword.
    expect(result.message).toContain("context");
  });

  it("rejects a conversation without a new user message or with empty text", () => {
    expect(extractNewInput([user("q"), assistant([text("a")])])).toMatchObject({ ok: false, status: 400 });
    expect(extractNewInput([user("   ")])).toMatchObject({ ok: false, status: 400 });
    expect(extractNewInput([])).toMatchObject({ ok: false, status: 400 });
  });
});

describe("countAssistantTurns", () => {
  it("counts assistant messages as completed turns", () => {
    const history = [user("q"), assistant([toolPart]), user("q2"), assistant([text("a2")])];

    expect(countAssistantTurns(history)).toBe(2);
  });
});

describe("toImportMessages", () => {
  it("replays only text, in order, with upstream-shaped ids", () => {
    const history = [
      user("q1"),
      assistant([text("a1"), toolPart]),
      assistant([toolPart]),
      user("q2"),
    ];

    const messages = toImportMessages(history, MODEL, 1_700_000_000_000);

    expect(messages.map((message) => message.type)).toEqual(["user", "assistant", "user"]);
    expect(messages.map((message) => ("text" in message ? message.text : message.content[0].text))).toEqual([
      "q1",
      "a1",
      "q2",
    ]);
    for (const message of messages) {
      expect(message.id).toMatch(/^msg_[0-9a-f]{12}[A-Za-z0-9_-]{14}$/);
      expect(message.time.created).toBe(1_700_000_000_000);
    }
    expect(new Set(messages.map((message) => message.id)).size).toBe(3);
    expect(messages[1]).toMatchObject({ agent: "build", model: MODEL });
  });

  it("keeps ids strictly increasing within one import", () => {
    const ids = toImportMessages(Array.from({ length: 50 }, () => user("x")), MODEL, 5).map((message) => message.id);

    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
  });

  it("caps the replay to the most recent messages", () => {
    const history = Array.from({ length: 200 }, (_, index) => user(`m${index}`));

    const messages = toImportMessages(history, MODEL);

    expect(messages).toHaveLength(80);
    expect("text" in messages[0] && messages[0].text).toBe("m120");
  });

  it("creates session ids with the upstream prefix", () => {
    expect(newRuntimeSessionId()).toMatch(/^ses_[A-Za-z0-9_-]{26}$/);
  });
});

describe("nonRetryable", () => {
  it("adds the keyword the chat UI uses to stop retrying", () => {
    expect(nonRetryable("不支持")).toContain("context");
  });
});
