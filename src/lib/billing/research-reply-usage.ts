import { AsyncLocalStorage } from "node:async_hooks";
import type { ReplyUsage } from "@/lib/runtime/billing-contract/types";
import { tokensToCredits } from "./credits";

/**
 * Deep Research display usage is accumulated per run and attributed once.
 * Only tokens are added up here; credits are derived from the TOTAL with a
 * single ceil() at write time (the same tariff as the ledger), so the figure
 * shown in the UI matches the one-time charge instead of summing per-call
 * ceils — which is what made the ledger look like a stream of -1/-2 entries.
 */
type Meter = { sessionId: string; userId: string; unassignedTokens: number };

const researchUsage = new AsyncLocalStorage<Meter>();

export function withResearchUsage<T>(sessionId: string, userId: string, work: () => T): T {
  return researchUsage.run({ sessionId, userId, unassignedTokens: 0 }, work);
}

/** The `credits` arg is kept for call-site compatibility and intentionally ignored. */
export function recordResearchSettlement(userId: string, tokens: number, _credits?: number) {
  const meter = researchUsage.getStore();
  if (meter?.userId === userId) meter.unassignedTokens += tokens;
}

/** Attribute all settled calls since the previous visible research output exactly once. */
export async function persistResearchUsage<T>(
  sessionId: string,
  write: (usage: ReplyUsage | undefined) => Promise<T>,
): Promise<T> {
  const meter = researchUsage.getStore();
  if (!meter || meter.sessionId !== sessionId || meter.unassignedTokens <= 0) return write(undefined);
  const tokens = meter.unassignedTokens;
  meter.unassignedTokens = 0;
  try {
    return await write({ status: "settled", tokens, credits: tokensToCredits(tokens) });
  } catch (error) {
    meter.unassignedTokens += tokens;
    throw error;
  }
}
