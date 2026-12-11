import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import { deepResearchSessions, workspaces } from "@/lib/db/schema";
import { withResearchUsage } from "./research-reply-usage";
import { billingEnforced, withBillingUser } from "./model";
import { createAgentReplyMeter } from "./agent-reply-usage";
import { tokensToCredits } from "./credits";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import type { AgentBillingAttribution } from "@/lib/runtime/billing-contract/types";
import { assertNotSuspended, ensurePeriodFreeGrant, getUsage, settleCompletedUsage } from "./ledger";
async function researchOwner(sessionId: string) {
  const [row] = await db.select({
    title: deepResearchSessions.title,
    workspaceId: deepResearchSessions.workspaceId,
    userId: workspaces.ownerUserId,
  }).from(deepResearchSessions)
    .innerJoin(workspaces, eq(deepResearchSessions.workspaceId, workspaces.id))
    .where(eq(deepResearchSessions.id, sessionId));
  if (!row?.userId) throw new Error("Research session has no billing owner");
  return { userId: row.userId, title: row.title, workspaceId: row.workspaceId };
}
export async function requireResearchCredits(sessionId: string) {
  const { userId } = await researchOwner(sessionId);
  await ensurePeriodFreeGrant(userId);
  const usage = await getUsage(userId);
  assertNotSuspended(usage);
  if (usage.balanceCredits <= 0) throw new InsufficientCreditsError();
  return userId;
}

/**
 * Wrap one Deep Research run in a single, deferred charge.
 *
 * Model calls run with `deferSettlement = true`, so `meteredModel` records
 * their tokens but does NOT open/commit a ledger entry per call (which used
 * to produce a stream of -1/-2 rows). After the run finishes — including on
 * failure/abort, since tokens were still spent — we settle the summed tokens
 * once with the platform tariff `ceil(total / TOKENS_PER_CREDIT)`.
 */
export async function withResearchBilling<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  if (!billingEnforced()) return work();
  const { userId, title, workspaceId } = await researchOwner(sessionId);
  const attribution: AgentBillingAttribution = {
    agentRunId: randomUUID(),
    agentWorkspaceId: workspaceId,
    agentSessionId: sessionId,
  };
  const reply = createAgentReplyMeter(attribution, true);
  const source = `Deep Research · ${title}`;

  try {
    return await withResearchUsage(sessionId, userId, () =>
      withBillingUser(userId, () => work(), reply, source));
  } finally {
    const tokens = reply.usage()?.tokens ?? 0;
    if (tokens > 0) {
      const credits = tokensToCredits(tokens);
      // One ledger entry per run, keyed by this run's id for idempotency.
      const settlementId = `research-turn:${sessionId}:${attribution.agentRunId}`;
      try {
        await settleCompletedUsage(
          userId,
          settlementId,
          { tokens, credits },
          new AbortController().signal,
          source,
          attribution,
        );
      } catch (error) {
        // Never mask the run's own result, but make a lost charge visible.
        console.error("[billing] Deep Research final settlement failed", { sessionId, tokens, credits, error });
      }
    }
  }
}
