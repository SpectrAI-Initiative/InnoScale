import { describe, expect, it } from "vitest";
import type { UIMessageChunk } from "ai";
import type { OpenCodeEvent } from "../opencode/types";
import { presentToolName, presentToolOutput } from "./present";
import { TurnTranslator } from "./translator";

const MESSAGE = "oc_message";

function harness() {
  const chunks: UIMessageChunk[] = [];
  const translator = new TurnTranslator((chunk) => chunks.push(chunk), MESSAGE);
  return { chunks, translator };
}

let seq = 0;
function durable(type: string, data: Record<string, unknown>, options: { noSeq?: boolean } = {}) {
  seq += 1;
  return {
    id: `evt_${seq}`,
    created: Date.now(),
    type,
    ...(options.noSeq ? {} : { durable: { aggregateID: "ses_1", seq, version: 1 } }),
    data: { sessionID: "ses_1", ...data },
  } as OpenCodeEvent;
}

function live(type: string, data: Record<string, unknown>): OpenCodeEvent {
  return { id: "evt_live", created: Date.now(), type, data: { sessionID: "ses_1", ...data } };
}

const TEXT = { assistantMessageID: "msg_a", ordinal: 0 };

describe("TurnTranslator", () => {
  it("starts the message with the given id", () => {
    const { chunks } = harness();
    expect(chunks).toEqual([{ type: "start", messageId: MESSAGE }]);
  });

  it("streams text deltas and completes whatever was not streamed at the end", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.step.started", { assistantMessageID: "msg_a" }));
    translator.onDurable(durable("session.text.started", TEXT));
    translator.onEphemeral(live("session.text.delta", { ...TEXT, delta: "Hel" }));
    translator.onEphemeral(live("session.text.delta", { ...TEXT, delta: "lo" }));
    translator.onDurable(durable("session.text.ended", { ...TEXT, text: "Hello world" }));
    translator.onDurable(durable("session.step.ended", { assistantMessageID: "msg_a" }));
    translator.onDurable(durable("session.execution.succeeded", {}));
    translator.close();

    expect(chunks).toEqual([
      { type: "start", messageId: MESSAGE },
      { type: "start-step" },
      { type: "text-start", id: "msg_a:0" },
      { type: "text-delta", id: "msg_a:0", delta: "Hel" },
      { type: "text-delta", id: "msg_a:0", delta: "lo" },
      { type: "text-delta", id: "msg_a:0", delta: " world" },
      { type: "text-end", id: "msg_a:0" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  it("sends the whole text when no live delta arrived", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.text.ended", { ...TEXT, text: "complete answer" }));
    translator.close();

    expect(chunks.slice(1)).toEqual([
      { type: "text-start", id: "msg_a:0" },
      { type: "text-delta", id: "msg_a:0", delta: "complete answer" },
      { type: "text-end", id: "msg_a:0" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  it("ignores deltas for a part that already ended", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.text.ended", { ...TEXT, text: "done" }));
    translator.onEphemeral(live("session.text.delta", { ...TEXT, delta: "late" }));

    expect(chunks.filter((chunk) => chunk.type === "text-delta")).toHaveLength(1);
  });

  it("keeps several text parts of one assistant message apart by ordinal", () => {
    const { chunks, translator } = harness();

    // `ordinal` is a number on the wire; dropping it would merge the two parts.
    translator.onDurable(durable("session.text.ended", { ...TEXT, text: "first" }));
    translator.onDurable(durable("session.text.ended", { assistantMessageID: "msg_a", ordinal: 1, text: "second" }));
    translator.close();

    const starts = chunks.filter((chunk) => chunk.type === "text-start").map((chunk) => (chunk as { id: string }).id);
    expect(starts).toEqual(["msg_a:0", "msg_a:1"]);
    const text = chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => (chunk as { delta: string }).delta).join("");
    expect(text).toBe("firstsecond");
  });

  it("maps tool calls onto the legacy cards and never ends on a tool call", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.step.started", { assistantMessageID: "msg_a" }));
    translator.onDurable(durable("session.tool.input.started", { assistantMessageID: "msg_a", id: "call_1", name: "shell" }));
    translator.onDurable(
      durable("session.tool.called", { assistantMessageID: "msg_a", id: "call_1", input: { command: "ls" } }),
    );
    translator.onDurable(
      durable("session.tool.success", {
        assistantMessageID: "msg_a",
        id: "call_1",
        content: [{ type: "text", text: "a.txt\nb.txt" }],
        metadata: { exit: 0 },
      }),
    );
    translator.onDurable(durable("session.step.ended", { assistantMessageID: "msg_a" }));
    translator.onDurable(durable("session.execution.succeeded", {}));
    translator.close();

    expect(chunks).toEqual([
      { type: "start", messageId: MESSAGE },
      { type: "start-step" },
      { type: "tool-input-start", toolCallId: "call_1", toolName: "bash" },
      { type: "tool-input-available", toolCallId: "call_1", toolName: "bash", input: { command: "ls" } },
      { type: "tool-output-available", toolCallId: "call_1", output: { stdout: "a.txt\nb.txt", stderr: "", exitCode: 0 } },
      { type: "finish-step" },
      { type: "text-start", id: "tail" },
      { type: "text-end", id: "tail" },
      { type: "finish", finishReason: "stop" },
    ]);
  });

  it("supplies an empty input when a tool result arrives without a call event", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.tool.failed", { assistantMessageID: "msg_a", id: "call_9", error: { name: "Tool.Error", data: { message: "boom" } } }));
    translator.close();

    expect(chunks).toContainEqual({ type: "tool-input-available", toolCallId: "call_9", toolName: "tool", input: {} });
    expect(chunks).toContainEqual({ type: "tool-output-error", toolCallId: "call_9", errorText: "boom" });
  });

  it("reports a failed run as an error chunk", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.execution.failed", { error: { name: "SessionError", data: { message: "provider down" } } }));
    translator.close();

    expect(chunks).toContainEqual({ type: "error", errorText: "provider down" });
    expect(chunks.at(-1)).toEqual({ type: "finish", finishReason: "error" });
  });

  it("reports an interrupted run as an abort", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.execution.interrupted", { reason: "user" }));
    translator.close();

    expect(chunks.at(-1)).toEqual({ type: "abort" });
  });

  it("ignores events it does not need to show", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.inbox.enqueued", { inboxID: "msg_u" }));
    translator.onDurable(durable("session.compaction.started", { reason: "auto" }, { noSeq: true }));
    translator.onEphemeral(live("session.tool.progress", { assistantMessageID: "msg_a", id: "call_1", metadata: {} }));
    translator.close();

    expect(chunks).toHaveLength(2);
    expect(translator.outcome).toBeNull();
  });

  it("closes reasoning parts that never ended and ignores input after close", () => {
    const { chunks, translator } = harness();

    translator.onDurable(durable("session.reasoning.started", TEXT));
    translator.onDurable(durable("session.step.started", { assistantMessageID: "msg_a" }));
    translator.close();
    translator.onDurable(durable("session.text.ended", { ...TEXT, text: "ignored" }));

    expect(chunks.slice(1)).toEqual([
      { type: "reasoning-start", id: "msg_a:0" },
      { type: "start-step" },
      { type: "reasoning-end", id: "msg_a:0" },
      { type: "finish-step" },
      { type: "finish", finishReason: "stop" },
    ]);
  });
});

describe("presentation shims", () => {
  it("renames only the tools that have a legacy card", () => {
    expect(presentToolName("read")).toBe("readFile");
    expect(presentToolName("write")).toBe("writeFile");
    expect(presentToolName("shell")).toBe("bash");
    expect(presentToolName("edit")).toBe("edit");
  });

  it("shapes file and shell outputs like the legacy tools", () => {
    expect(presentToolOutput("read", { filePath: "/research/a.md" }, [{ type: "text", text: "# hi" }], undefined)).toEqual({
      path: "/research/a.md",
      content: "# hi",
    });
    expect(presentToolOutput("write", { filePath: "/research/a.md", content: "héllo" }, [], undefined)).toEqual({
      path: "/research/a.md",
      bytesWritten: 6,
    });
    expect(presentToolOutput("shell", { command: "ls" }, [{ type: "text", text: "x" }], { exit: 127 })).toEqual({
      stdout: "x",
      stderr: "",
      exitCode: 127,
    });
    expect(presentToolOutput("webfetch", { url: "https://x" }, [{ type: "text", text: "page" }], { status: 200 })).toEqual({
      output: "page",
      metadata: { status: 200 },
    });
  });
});
