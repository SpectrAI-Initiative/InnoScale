import type { UIMessage } from "ai";

export type NewInputResult =
  | { ok: true; text: string; history: UIMessage[] }
  | { ok: false; status: number; message: string };

/**
 * The chat UI retries a failed turn up to three times unless the error text
 * contains one of a few keywords (agent-panel.tsx). Requests we reject on
 * purpose must not be retried, so they carry the "context" keyword.
 */
export function nonRetryable(message: string): string {
  return `${message} (context: request rejected by the OpenCode runtime bridge)`;
}

export function messageText(message: UIMessage): string {
  return (message.parts ?? [])
    .filter((part) => part.type === "text")
    .map((part) => (part as { text: string }).text)
    .join("")
    .trim();
}

function hasFilePart(message: UIMessage): boolean {
  return (message.parts ?? []).some((part) => part.type === "file");
}

/**
 * The UI resends the whole conversation on every turn and sends no session
 * id. Only the user messages after the last assistant message are new;
 * everything before them is history.
 */
export function extractNewInput(messages: UIMessage[]): NewInputResult {
  let start = messages.length;
  while (start > 0 && messages[start - 1].role === "user") start -= 1;
  const trailing = messages.slice(start);

  if (trailing.length === 0) {
    return { ok: false, status: 400, message: nonRetryable("没有需要发送的新消息。") };
  }
  if (trailing.some(hasFilePart)) {
    return {
      ok: false,
      status: 400,
      message: nonRetryable("图片附件在 OpenCode 运行时下暂不支持，请去掉图片后重试。"),
    };
  }
  const text = trailing.map(messageText).filter(Boolean).join("\n\n");
  if (!text) {
    return { ok: false, status: 400, message: nonRetryable("消息内容为空。") };
  }
  return { ok: true, text, history: messages.slice(0, start) };
}

/** Turns the UI shows as completed before the new input. */
export function countAssistantTurns(history: UIMessage[]): number {
  return history.filter((message) => message.role === "assistant").length;
}
