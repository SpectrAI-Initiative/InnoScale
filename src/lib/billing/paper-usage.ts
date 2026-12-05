import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { tokensToCredits } from "./credits";
import { settleCompletedUsage } from "./ledger";

const paperUsage = new AsyncLocalStorage<{ userId: string; tokens: number }>();

export function getPaperUsage(userId: string) {
  const usage = paperUsage.getStore();
  return usage?.userId === userId ? usage : undefined;
}

export function withPaperUsage<T>(userId: string, source: string, signal: AbortSignal, work: (settle: () => Promise<number | undefined>) => T): T {
  const usage = { userId, tokens: 0 };
  const id = `paper:${randomUUID()}`;
  let settled: Promise<number | undefined> | undefined;
  return paperUsage.run(usage, () => work(() => settled ??= (async () => {
    if (!usage.tokens) return undefined;
    const credits = tokensToCredits(usage.tokens);
    await settleCompletedUsage(userId, id, { tokens: usage.tokens, credits }, signal, source);
    return credits;
  })()));
}
