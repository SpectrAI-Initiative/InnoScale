import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { deepResearchSessions, workspaces } from "@/lib/db/schema";
import { withResearchUsage } from "./research-reply-usage";
import { billingEnforced, withBillingUser } from "./model";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import { assertNotSuspended, ensurePeriodFreeGrant, getUsage } from "./ledger";
async function researchOwner(sessionId: string) {
  const [row] = await db.select({ title: deepResearchSessions.title, userId: workspaces.ownerUserId }).from(deepResearchSessions)
    .innerJoin(workspaces, eq(deepResearchSessions.workspaceId, workspaces.id))
    .where(eq(deepResearchSessions.id, sessionId));
  if (!row?.userId) throw new Error("Research session has no billing owner");
  return { userId: row.userId, title: row.title };
}
export async function requireResearchCredits(sessionId: string) {
  const { userId } = await researchOwner(sessionId);
  await ensurePeriodFreeGrant(userId);
  const usage = await getUsage(userId);
  assertNotSuspended(usage);
  if (usage.balanceCredits <= 0) throw new InsufficientCreditsError();
  return userId;
}
export async function withResearchBilling<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  if (!billingEnforced()) return work();
  const { userId, title } = await researchOwner(sessionId);
  return withResearchUsage(sessionId, userId, () => withBillingUser(userId, work, undefined, `Deep Research · ${title}`));
}
