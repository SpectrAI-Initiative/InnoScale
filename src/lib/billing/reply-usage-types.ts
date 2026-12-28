import type { UIMessage } from "ai";
import { isCreditAmount } from "./credits";
import { isEmptyAssistantMessage } from "@/lib/agent/sanitize-agent-messages";
import {
  isAgentContinuation,
  type ReplyUsage,
} from "@/lib/runtime/billing-contract/types";

export type { ReplyUsage };
export { isAgentContinuation };

export function readReplyUsage(metadata: unknown): ReplyUsage | undefined {
  if (!metadata || typeof metadata !== "object" || !("billingUsage" in metadata)) return;
  const usage = metadata.billingUsage;
  if (!usage || typeof usage !== "object" || !("status" in usage)) return;
  if ((usage.status === "settled" || usage.status === "pending") && "tokens" in usage && "credits" in usage
    && typeof usage.tokens === "number" && Number.isSafeInteger(usage.tokens) && usage.tokens >= 0
    && isCreditAmount(usage.credits) && usage.credits >= 0) {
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
  return usage?.credits === undefined ? undefined : `已消耗 ${usage.credits.toLocaleString("zh-CN", { maximumFractionDigits: 1 })} 算力`;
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
