/** Ledger amounts are integer credits; provider usage is measured in tokens. */
export const TOKENS_PER_CREDIT = 20_000;
export const PERIOD_FREE_CREDITS = 5_000;
export const PERIOD_TIME_ZONE = "Asia/Shanghai";

export function tokensToCredits(tokens: number): number {
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    throw new RangeError("tokens must be a non-negative safe integer");
  }
  return Math.ceil(tokens / TOKENS_PER_CREDIT);
}

export function billingPeriodId(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PERIOD_TIME_ZONE, year: "numeric", month: "2-digit",
  }).formatToParts(now);
  return `${parts.find((part) => part.type === "year")!.value}-${parts.find((part) => part.type === "month")!.value}`;
}
