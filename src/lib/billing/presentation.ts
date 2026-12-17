import { and, eq, gte, lt, sql } from "drizzle-orm";
import { billingDb as db } from "./database";
import { billingAccounts, billingLedger } from "@/lib/db/schema";
import { billingPeriodId, PERIOD_TIME_ZONE, tokensToCredits, TOKENS_PER_CREDIT } from "./credits";
import { freeGrantPolicy } from "./config";
import { enrichLedgerAttribution } from "./attribution";

export type TrendRange = "7d" | "30d" | "period";

const DAY = 86_400_000;
const SHANGHAI_OFFSET = 8 * 3_600_000;
const asDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const monthStart = (period: string) => Date.parse(period + "-01T00:00:00Z");

function nextMonth(start: number) {
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
}

/**
 * Legacy rows were written while the dedicated billing instance still used
 * bigint credit columns, so 0.6 became 1 and 0.4 became 0. Token counts were
 * always exact. Prefer the one-decimal amount recomputed from tokens and only
 * fall back to the stored value for non-model rows without tokens.
 */
function usageCredits(row: { tokens: number | null; deltaCredits: number }): number {
  const stored = Math.max(0, Math.round(Math.abs(Number(row.deltaCredits ?? 0)) * 10) / 10);
  if (row.tokens !== null && row.tokens !== undefined && row.tokens > 0) {
    return tokensToCredits(row.tokens);
  }
  return stored;
}

function billingPolicy(now: Date) {
  const policy = freeGrantPolicy(now);
  const period = billingPeriodId(now);
  const nextGrant = nextMonth(monthStart(period)) - SHANGHAI_OFFSET;
  return {
    period, timezone: PERIOD_TIME_ZONE,
    freeWindowActive: policy.active,
    freeWindowUntil: policy.until || null,
    periodCredits: policy.active ? policy.credits : 0,
    tokensPerCredit: TOKENS_PER_CREDIT,
    carryOverUnused: true,
    nextGrantAt: policy.active && policy.until && nextGrant <= Date.parse(policy.until)
      ? new Date(nextGrant).toISOString() : null,
  };
}

function contact() {
  const email = process.env.NEXT_PUBLIC_SUPPORT_EMAIL?.trim() || "support@innoscale.ai";
  return { email: email && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email) ? email : null, subject: "InnoScale 额度申请" };
}

export async function subscriptionView(userId: string, now = new Date()) {
  void userId;
  const policy = billingPolicy(now);
  return {
    period: policy.period, timezone: policy.timezone,
    plan: {
      code: "free", name: "限时免费", status: policy.freeWindowActive ? "active" : "ended",
      periodType: "monthly", periodCredits: policy.periodCredits, freeWindowUntil: policy.freeWindowUntil,
      tokensPerCredit: policy.tokensPerCredit, tokenEquivalent: policy.periodCredits * policy.tokensPerCredit,
      nextGrantAt: policy.nextGrantAt, carryOverUnused: policy.carryOverUnused,
    },
    contact: contact(), dataSource: "live" as const, updatedAt: now.toISOString(),
  };
}

export async function usageView(userId: string, range: TrendRange, requestedPeriod?: string, now = new Date()) {
  const policy = billingPolicy(now);
  const today = Date.parse(asDate(now.getTime() + SHANGHAI_OFFSET) + "T00:00:00Z");
  const period = requestedPeriod ?? policy.period;
  const start = monthStart(period);
  const periodEnd = Math.min(nextMonth(start), today + DAY);
  const from = range === "period" ? start : today - (range === "7d" ? 6 : 29) * DAY;
  const to = range === "period" ? periodEnd : today + DAY;

  // Ledger writers use ISO UTC or the schema's UTC timestamp default.
  const timestamp = sql`replace(left(${billingLedger.createdAt}, 19), 'T', ' ')`;
  const day = sql<string>`date_format(date_add(${timestamp}, interval 8 hour), '%Y-%m-%d')`;
  const utcBoundary = (ms: number) => new Date(ms - SHANGHAI_OFFSET).toISOString().slice(0, 19).replace("T", " ");
  const within = (begin: number, end: number) => and(eq(billingLedger.userId, userId),
    gte(timestamp, utcBoundary(begin)), lt(timestamp, utcBoundary(end)));

  const [[account], aggregates, rows] = await Promise.all([
    db.select().from(billingAccounts).where(eq(billingAccounts.userId, userId)),
    db.select({
      day, kind: billingLedger.kind,
      // Recompute usage credits from exact tokens at read time, so a legacy
      // bigint row can never make the summary or trend show whole numbers.
      credits: sql<number>`coalesce(sum(case
        when ${billingLedger.kind} = 'usage' then
          case when ${billingLedger.tokens} > 0
            then -greatest(0.1, round(${billingLedger.tokens} / 2000, 0) / 10)
            else ${billingLedger.deltaCredits} end
        else ${billingLedger.deltaCredits} end), 0)`.mapWith(Number),
      tokens: sql<number>`coalesce(sum(${billingLedger.tokens}), 0)`.mapWith(Number),
    }).from(billingLedger).where(within(Math.min(from, start), Math.max(to, periodEnd))).groupBy(day, billingLedger.kind),
    db.select({
      id: billingLedger.id, at: billingLedger.createdAt, kind: billingLedger.kind, reason: billingLedger.reason,
      tokens: billingLedger.tokens, deltaCredits: billingLedger.deltaCredits, balanceAfter: billingLedger.balanceCredits,
    }).from(billingLedger).where(within(from, to))
      .orderBy(sql`${timestamp} desc`, sql`${billingLedger.id} desc`).limit(51),
  ]);
  const trend = new Map<string, { label: string; credits: number; tokens: number }>();
  for (let d = from; d < to; d += DAY) {
    const date = asDate(d);
    trend.set(date, { label: date.slice(5), credits: 0, tokens: 0 });
  }
  let usedCredits = 0, usedTokens = 0, grantedCredits = 0, manualTopupCredits = 0;
  for (const row of aggregates) {
    if (row.day >= asDate(start) && row.day < asDate(periodEnd)) {
      if (row.kind === "usage") { usedCredits -= row.credits; usedTokens += row.tokens; }
      if (row.kind === "period_free_grant") grantedCredits += row.credits;
      if (row.kind === "manual_topup") manualTopupCredits += row.credits;
    }
    const point = trend.get(row.day);
    if (point && row.kind === "usage") { point.credits -= row.credits; point.tokens += row.tokens; }
  }
  const balanceCredits = account?.balanceCredits ?? 0;
  const reservedCredits = account?.reservedCredits ?? 0;
  const availableCredits = balanceCredits;
  const totalCredits = balanceCredits + usedCredits;
  // Resolve raw `opencode:<sid>` reasons to conversation names at read time,
  // so historical rows are labelled without a backfill and the gateway is untouched.
  const enriched = (await enrichLedgerAttribution(rows)).map((row) =>
    row.kind === "usage"
      ? { ...row, deltaCredits: -usageCredits({ tokens: row.tokens, deltaCredits: row.deltaCredits }) }
      : row);
  return {
    ...policy, period, accountStatus: availableCredits > 0 ? "active" : "exhausted",
    balanceCredits, reservedCredits, availableCredits, balanceTokens: availableCredits * TOKENS_PER_CREDIT,
    totalCredits, grantedCredits, manualTopupCredits, usedCredits, usedTokens,
    usedPercent: period === policy.period && totalCredits ? Math.round(usedCredits / totalCredits * 100) : null,
    trendUnit: "credit" as const, trend: [...trend.values()], ledger: enriched.slice(0, 50), ledgerTruncated: enriched.length > 50,
    contact: contact(), dataSource: "live" as const, updatedAt: now.toISOString(),
  };
}

export type SubscriptionView = Awaited<ReturnType<typeof subscriptionView>>;
export type UsageView = Awaited<ReturnType<typeof usageView>>;
