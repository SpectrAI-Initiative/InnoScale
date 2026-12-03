import type { UIMessage } from "ai";

export type ReplyUsage =
  | { status: "settled"; tokens: number; credits: number }
  | { status: "pending" };

export function readReplyUsage(metadata: unknown): ReplyUsage | undefined {
  if (!metadata || typeof metadata !== "object" || !("billingUsage" in metadata)) return;
  const usage = metadata.billingUsage;
  if (!usage || typeof usage !== "object" || !("status" in usage)) return;
  if (usage.status === "pending") return { status: "pending" };
  if (usage.status === "settled" && "tokens" in usage && "credits" in usage
    && typeof usage.tokens === "number" && Number.isSafeInteger(usage.tokens) && usage.tokens >= 0
    && typeof usage.credits === "number" && Number.isSafeInteger(usage.credits) && usage.credits >= 0) {
    return { status: "settled", tokens: usage.tokens, credits: usage.credits };
  }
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
