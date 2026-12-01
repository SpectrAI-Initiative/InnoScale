import type { UIMessageChunk, UIMessageStreamWriter } from "ai";
import type { OpenCodeEvent } from "../opencode/types";
import { formatError, presentToolName, presentToolOutput } from "./present";

/** The write function of an AI SDK UI message stream writer. */
export type ChunkWriter = UIMessageStreamWriter["write"];
export type TurnOutcome = "succeeded" | "failed" | "interrupted";

type EventData = Record<string, unknown>;
type StreamKind = "text" | "reasoning";

interface StreamPart {
  kind: StreamKind;
  sent: number;
  closed: boolean;
}

interface ToolPart {
  name: string;
  input: Record<string, unknown>;
  announced: boolean;
  inputSent: boolean;
}

/** String fields as-is; numeric fields (such as a part's `ordinal`) in their string form. */
function field(data: EventData, key: string): string {
  const value = data[key];
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function partKey(messageID: string, ordinal: string): string {
  return `${messageID}:${ordinal}`;
}

/**
 * Translates one OpenCode turn into the UI message stream the InnoScale chat
 * UI already consumes. Durable events (from the per-session log) are the
 * source of truth; live deltas from the global feed are only an optimization,
 * so a dropped delta never loses text: the part's `ended` event carries the
 * full text and whatever was not streamed yet is sent then.
 *
 * The message never ends on a tool call: the UI treats that as an unfinished
 * task and would keep sending "continue" on its own.
 */
export class TurnTranslator {
  private readonly parts = new Map<string, StreamPart>();
  private readonly tools = new Map<string, ToolPart>();
  private stepOpen = false;
  private lastPart: "none" | StreamKind | "tool" = "none";
  private executionSeen = false;
  private current: TurnOutcome | null = null;
  private closed = false;

  constructor(
    private readonly write: ChunkWriter,
    messageId: string,
  ) {
    write({ type: "start", messageId });
  }

  get outcome(): TurnOutcome | null {
    return this.current;
  }

  /** True once a `session.execution.started` event was seen for this turn. */
  get executionStarted(): boolean {
    return this.executionSeen;
  }

  /** Durable event from the per-session log. */
  onDurable(event: OpenCodeEvent): void {
    if (this.closed) return;
    const data = event.data as EventData;
    const messageID = field(data, "assistantMessageID");

    switch (event.type) {
      case "session.step.started":
        this.closeStep();
        this.write({ type: "start-step" });
        this.stepOpen = true;
        return;
      case "session.step.ended":
        this.closeStep();
        return;
      case "session.text.started":
        this.startPart("text", messageID, field(data, "ordinal"));
        return;
      case "session.text.ended":
        this.endPart("text", messageID, field(data, "ordinal"), field(data, "text"));
        return;
      case "session.reasoning.started":
        this.startPart("reasoning", messageID, field(data, "ordinal"));
        return;
      case "session.reasoning.ended":
        this.endPart("reasoning", messageID, field(data, "ordinal"), field(data, "text"));
        return;
      case "session.tool.input.started": {
        const id = field(data, "id");
        this.announce(this.tool(id, field(data, "name")), id);
        return;
      }
      case "session.tool.called": {
        const id = field(data, "id");
        this.sendInput(this.tool(id), id, asRecord(data.input));
        return;
      }
      case "session.tool.success": {
        const id = field(data, "id");
        const tool = this.tool(id);
        if (!tool.inputSent) this.sendInput(tool, id, {});
        this.write({
          type: "tool-output-available",
          toolCallId: id,
          output: presentToolOutput(tool.name, tool.input, data.content, data.metadata),
        });
        this.lastPart = "tool";
        return;
      }
      case "session.tool.failed": {
        const id = field(data, "id");
        const tool = this.tool(id);
        if (!tool.inputSent) this.sendInput(tool, id, {});
        this.write({ type: "tool-output-error", toolCallId: id, errorText: formatError(data.error) });
        this.lastPart = "tool";
        return;
      }
      case "session.execution.started":
        this.executionSeen = true;
        return;
      case "session.execution.succeeded":
        this.current = "succeeded";
        return;
      case "session.execution.failed":
        this.write({ type: "error", errorText: formatError(data.error) });
        this.current = "failed";
        return;
      case "session.execution.interrupted":
        this.current = "interrupted";
        return;
      default:
        // Inbox bookkeeping, compaction, renames, retries: nothing to show.
    }
  }

  /** Live-only event from the global feed. */
  onEphemeral(event: OpenCodeEvent): void {
    if (this.closed) return;
    const kind: StreamKind | null =
      event.type === "session.text.delta"
        ? "text"
        : event.type === "session.reasoning.delta"
          ? "reasoning"
          : null;
    if (!kind) return;

    const data = event.data as EventData;
    const messageID = field(data, "assistantMessageID");
    const ordinal = field(data, "ordinal");
    // A delta that arrives before the durable `started` event is still safe to show.
    this.startPart(kind, messageID, ordinal);
    const part = this.parts.get(partKey(messageID, ordinal));
    const delta = field(data, "delta");
    if (!part || part.closed || !delta) return;
    this.write({ type: `${kind}-delta`, id: partKey(messageID, ordinal), delta } as UIMessageChunk);
    part.sent += delta.length;
    this.lastPart = kind;
  }

  /** Completes the message. Safe to call more than once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [key, part] of this.parts) {
      if (!part.closed) this.write({ type: `${part.kind}-end`, id: key } as UIMessageChunk);
    }
    this.closeStep();
    if (this.lastPart === "tool") {
      // End on an (empty) text part so the UI does not auto-continue.
      this.write({ type: "text-start", id: "tail" });
      this.write({ type: "text-end", id: "tail" });
    }
    if (this.current === "interrupted") {
      this.write({ type: "abort" });
    } else {
      this.write({ type: "finish", finishReason: this.current === "failed" ? "error" : "stop" });
    }
  }

  private startPart(kind: StreamKind, messageID: string, ordinal: string) {
    const key = partKey(messageID, ordinal);
    if (this.parts.has(key)) return;
    this.parts.set(key, { kind, sent: 0, closed: false });
    this.write({ type: `${kind}-start`, id: key });
    this.lastPart = kind;
  }

  private endPart(kind: StreamKind, messageID: string, ordinal: string, full: string) {
    this.startPart(kind, messageID, ordinal);
    const key = partKey(messageID, ordinal);
    const part = this.parts.get(key);
    if (!part || part.closed) return;
    const remaining = full.slice(part.sent);
    if (remaining) this.write({ type: `${kind}-delta`, id: key, delta: remaining } as UIMessageChunk);
    this.write({ type: `${kind}-end`, id: key });
    part.closed = true;
    this.lastPart = kind;
  }

  private tool(id: string, name?: string): ToolPart {
    let tool = this.tools.get(id);
    if (!tool) {
      tool = { name: "tool", input: {}, announced: false, inputSent: false };
      this.tools.set(id, tool);
    }
    if (name && tool.name === "tool") tool.name = name;
    return tool;
  }

  private announce(tool: ToolPart, id: string) {
    if (tool.announced) return;
    this.write({ type: "tool-input-start", toolCallId: id, toolName: presentToolName(tool.name) });
    tool.announced = true;
  }

  private sendInput(tool: ToolPart, id: string, input: Record<string, unknown>) {
    if (tool.inputSent) return;
    this.announce(tool, id);
    this.write({ type: "tool-input-available", toolCallId: id, toolName: presentToolName(tool.name), input });
    tool.input = input;
    tool.inputSent = true;
    this.lastPart = "tool";
  }

  private closeStep() {
    if (!this.stepOpen) return;
    this.write({ type: "finish-step" });
    this.stepOpen = false;
  }
}
