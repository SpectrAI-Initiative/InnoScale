import type { UIMessage } from "ai";

const MAX_STORED_MESSAGES = 5000;

function messageId(message: UIMessage | null | undefined): string {
  return typeof message?.id === "string" ? message.id.trim() : "";
}

function isKeepable(message: UIMessage | null | undefined): message is UIMessage {
  if (!message || typeof message !== "object") return false;
  const id = messageId(message);
  if (!id) return false;
  if (message.role !== "user" && message.role !== "assistant" && message.role !== "system") {
    return false;
  }
  return true;
}

export function isEmptyAssistantMessage(message: UIMessage): boolean {
  return message.role === "assistant" && !(message.parts ?? []).some(part =>
    part.type === "text" || part.type === "reasoning"
      ? Boolean(part.text.trim())
      : part.type !== "step-start",
  );
}

function richness(message: UIMessage): number {
  return JSON.stringify(message).length;
}

/** Drop empty-id / duplicate assistant bubbles; keep last-seen content per id. */
export function sanitizeStoredMessages(messages: unknown): UIMessage[] {
  if (!Array.isArray(messages)) return [];
  const order: string[] = [];
  const byId = new Map<string, UIMessage>();
  for (const raw of messages) {
    const message = raw as UIMessage;
    if (!isKeepable(message)) continue;
    const id = messageId(message);
    if (byId.has(id)) {
      const current = byId.get(id)!;
      if (richness(message) >= richness(current)) {
        byId.set(id, message);
      }
    } else {
      byId.set(id, message);
      order.push(id);
    }
    if (order.length >= MAX_STORED_MESSAGES) break;
  }
  return order.map((id) => byId.get(id)!);
}

/** Union two lists by id. `primary` wins order; richer payload wins on conflict. */
export function mergeMessageLists(
  primary: UIMessage[],
  secondary: UIMessage[],
): UIMessage[] {
  const order: string[] = [];
  const byId = new Map<string, UIMessage>();
  const add = (message: UIMessage) => {
    if (!isKeepable(message)) return;
    const id = messageId(message);
    if (byId.has(id)) {
      const current = byId.get(id)!;
      if (richness(message) >= richness(current)) {
        byId.set(id, message);
      }
    } else {
      byId.set(id, message);
      order.push(id);
    }
  };
  for (const message of sanitizeStoredMessages(primary)) add(message);
  for (const message of sanitizeStoredMessages(secondary)) add(message);
  return order.map((id) => byId.get(id)!);
}

export function messagesEqual(left: UIMessage[], right: UIMessage[]): boolean {
  return JSON.stringify(sanitizeStoredMessages(left)) === JSON.stringify(sanitizeStoredMessages(right));
}
