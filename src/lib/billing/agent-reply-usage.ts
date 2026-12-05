import { and, eq, inArray, sql } from "drizzle-orm";
import type { UIMessage } from "ai";
import { billingDb as db } from "./database";
import { billingLedger, billingReservations } from "@/lib/db/schema";
import type { AgentBillingAttribution } from "@/lib/runtime/billing-contract/types";
import { withReplyUsage, type ReplyUsage } from "./reply-usage-types";

type Settlement = { tokens: number; credits: number } | null;

function summarize(calls: Iterable<Settlement>): ReplyUsage | undefined {
  let total: Extract<ReplyUsage, { status: "settled" }> | undefined;
  let hasPending = false;
  for (const call of calls) {
    if (!call) { hasPending = true; continue; }
    total ??= { status: "settled", tokens: 0, credits: 0 };
    total.tokens += call.tokens;
    total.credits += call.credits;
  }
  return hasPending ? {
    status: "pending",
    ...(total ? { tokens: total.tokens, credits: total.credits } : {}),
  } : total;
}

export function createAgentReplyMeter(attribution: AgentBillingAttribution, deferSettlement = false) {
  const calls = new Map<string, Settlement>();
  return {
    attribution,
    deferSettlement,
    started: (id: string) => calls.set(id, null),
    settled: (id: string, tokens: number, credits: number) => calls.set(id, { tokens, credits }),
    usage: () => summarize(calls.values()),
  };
}

export type AgentReplyMeter = ReturnType<typeof createAgentReplyMeter>;

export async function loadAgentReplyUsage(
  userId: string,
  workspaceId: string,
  sessionId: string,
  messages: UIMessage[],
): Promise<UIMessage[]> {
  const ids = [...new Set(messages.filter(message => message.role === "assistant"
    && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(message.id))
    .map(message => message.id))];
  const calls = new Map<string, Settlement[]>();
  for (let offset = 0; offset < ids.length; offset += 500) {
    const rows = await db.select({
      runId: billingReservations.agentRunId,
      tokens: billingLedger.tokens,
      delta: billingLedger.deltaCredits,
    }).from(billingReservations).leftJoin(billingLedger, and(
      eq(billingLedger.userId, billingReservations.userId),
      eq(billingLedger.idempotencyKey, sql`concat('settle:', ${billingReservations.id})`),
    )).where(and(
      eq(billingReservations.userId, userId),
      eq(billingReservations.agentWorkspaceId, workspaceId),
      eq(billingReservations.agentSessionId, sessionId),
      inArray(billingReservations.agentRunId, ids.slice(offset, offset + 500)),
    ));
    for (const { runId, tokens, delta } of rows) {
      if (!runId) continue;
      const settled = calls.get(runId) ?? [];
      settled.push(tokens === null || delta === null ? null : { tokens, credits: -delta || 0 });
      calls.set(runId, settled);
    }
  }
  const usage = new Map([...calls].map(([id, settlements]) => [id, summarize(settlements)]));
  return messages.map(message => withReplyUsage(message, message.role === "assistant" ? usage.get(message.id) : undefined));
}
