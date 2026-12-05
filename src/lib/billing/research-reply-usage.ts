import { AsyncLocalStorage } from "node:async_hooks";
import type { ReplyUsage } from "@/lib/runtime/billing-contract/types";

type Totals = { tokens: number; credits: number };
type Meter = { sessionId: string; userId: string; unassigned: Totals | undefined };

const researchUsage = new AsyncLocalStorage<Meter>();

export function withResearchUsage<T>(sessionId: string, userId: string, work: () => T): T {
  return researchUsage.run({ sessionId, userId, unassigned: undefined }, work);
}

export function recordResearchSettlement(userId: string, tokens: number, credits: number) {
  const meter = researchUsage.getStore();
  if (meter?.userId === userId) addSettlement(meter, { tokens, credits });
}

function addSettlement(meter: Meter, usage: Totals) {
  const current = meter.unassigned;
  meter.unassigned = {
    tokens: (current?.tokens ?? 0) + usage.tokens,
    credits: (current?.credits ?? 0) + usage.credits,
  };
}

/** Attribute settled calls since the previous visible research output exactly once. */
export async function persistResearchUsage<T>(
  sessionId: string,
  write: (usage: ReplyUsage | undefined) => Promise<T>,
): Promise<T> {
  const meter = researchUsage.getStore();
  if (!meter || meter.sessionId !== sessionId || !meter.unassigned) return write(undefined);
  const usage = meter.unassigned;
  meter.unassigned = undefined;
  try {
    return await write({ status: "settled", ...usage });
  } catch (error) {
    addSettlement(meter, usage);
    throw error;
  }
}
