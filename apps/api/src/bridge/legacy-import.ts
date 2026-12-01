import { nanoid } from "nanoid";
import type { UIMessage } from "ai";
import type { ImportAssistantMessage, ImportUserMessage, ModelRef } from "../opencode/types";
import { messageText } from "./new-input";

/** Longest history (most recent messages) that is replayed into a new runtime session. */
const MAX_IMPORT_MESSAGES = 80;

let lastTick = 0;
let counter = 0;

/** Same shape as upstream message ids: `msg_` + 26 time-ordered characters. */
function nextMessageId(now: number): string {
  if (now !== lastTick) {
    lastTick = now;
    counter = 0;
  }
  counter += 1;
  const value = BigInt(now) * 0x1000n + BigInt(counter);
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((value >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("");
  return `msg_${time}${nanoid(14)}`;
}

/**
 * Converts the InnoScale session history (UIMessage[]) into OpenCode messages
 * for `session/import`. Only text is replayed: tool calls, reasoning and
 * attachments of past turns are dropped.
 */
export function toImportMessages(
  history: UIMessage[],
  model: ModelRef,
  now = Date.now(),
): Array<ImportUserMessage | ImportAssistantMessage> {
  const messages: Array<ImportUserMessage | ImportAssistantMessage> = [];
  for (const message of history.slice(-MAX_IMPORT_MESSAGES)) {
    const text = messageText(message);
    if (!text) continue;
    if (message.role === "user") {
      messages.push({ id: nextMessageId(now), type: "user", text, time: { created: now } });
    } else if (message.role === "assistant") {
      messages.push({
        id: nextMessageId(now),
        type: "assistant",
        agent: "build",
        model,
        content: [{ type: "text", text }],
        time: { created: now },
      });
    }
  }
  return messages;
}

/** Session ids only need the `ses` prefix upstream; this mirrors upstream's length. */
export function newRuntimeSessionId(): string {
  return `ses_${nanoid(26)}`;
}
