import type { UIMessage } from "ai";
import { isEmptyAssistantMessage } from "@/lib/agent/sanitize-agent-messages";

export type ReplyUsage =
  | { status: "settled"; tokens: number; credits: number }
  | { status: "pending"; tokens?: number; credits?: number };

export function readReplyUsage(metadata: unknown): ReplyUsage | undefined {
  if (!metadata || typeof metadata !== "object" || !("billingUsage" in metadata)) return;
  const usage = metadata.billingUsage;
  if (!usage || typeof usage !== "object" || !("status" in usage)) return;
  if ((usage.status === "settled" || usage.status === "pending") && "tokens" in usage && "credits" in usage
    && typeof usage.tokens === "number" && Number.isSafeInteger(usage.tokens) && usage.tokens >= 0
    && typeof usage.credits === "number" && Number.isSafeInteger(usage.credits) && usage.credits >= 0) {
    return { status: usage.status, tokens: usage.tokens, credits: usage.credits };
  }
  if (usage.status === "pending") return { status: "pending" };
}

export function withReplyUsage(message: UIMessage, usage?: ReplyUsage): UIMessage {
  const metadata = message.metadata;
  if (!usage && (!metadata || typeof metadata !== "object" || !("billingUsage" in metadata))) {
    return message;
  }
  const fields = metadata && typeof metadata === "object" ? { ...metadata } : {};
  if ("billingUsage" in fields) delete fields.billingUsage;
  return { ...message, metadata: usage ? { ...fields, billingUsage: usage } : fields };
}


export function formatReplyUsage(usage: ReplyUsage | undefined): string | undefined {
  return usage?.credits === undefined ? undefined : `已扣 ${usage.credits.toLocaleString()} Credit`;
}

export function isAgentContinuation(message: UIMessage): boolean {
  return message.role === "user" && message.metadata !== null
    && typeof message.metadata === "object" && "autoContinuation" in message.metadata
    && message.metadata.autoContinuation === true;
}

/** A new user message starts a turn; internal continuations extend it. */
export function getAgentTurnTotals(messages: UIMessage[]): Map<string, ReplyUsage> {
  const totals = new Map<string, ReplyUsage>();
  let lastId: string | undefined;
  let tokens = 0;
  let credits = 0;
  let hasSettled = false;
  let pending = false;
  const save = () => {
    if (lastId && (pending || hasSettled)) totals.set(lastId, pending
      ? { status: "pending", ...(hasSettled ? { tokens, credits } : {}) }
      : { status: "settled", tokens, credits });
  };
  for (const message of messages) {
    if (message.role === "user" && !isAgentContinuation(message)) {
      save();
      lastId = undefined;
      tokens = credits = 0;
      hasSettled = pending = false;
    }
    if (message.role !== "assistant") continue;
    if (!isEmptyAssistantMessage(message)) lastId = message.id;
    const usage = readReplyUsage(message.metadata);
    if (!usage) continue;
    if (usage.status === "pending") pending = true;
    if (usage.tokens !== undefined && usage.credits !== undefined) {
      hasSettled = true;
      tokens += usage.tokens;
      credits += usage.credits;
    }
  }
  save();
  return totals;
}
