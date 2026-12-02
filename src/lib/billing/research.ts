import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { deepResearchSessions, workspaces } from "@/lib/db/schema";
import { billingEnforced, withBillingUser } from "./model";
import { ensurePeriodFreeGrant, getUsage, InsufficientCreditsError } from "./ledger";
export async function requireResearchCredits(sessionId: string) {
  const [row] = await db.select({ userId: workspaces.ownerUserId }).from(deepResearchSessions)
    .innerJoin(workspaces, eq(deepResearchSessions.workspaceId, workspaces.id))
    .where(eq(deepResearchSessions.id, sessionId));
  if (!row?.userId) throw new Error("Research session has no billing owner");
  await ensurePeriodFreeGrant(row.userId);
  if ((await getUsage(row.userId)).availableCredits <= 0) throw new InsufficientCreditsError();
  return row.userId;
}
export async function withResearchBilling<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
  if (!billingEnforced()) return work();
  return withBillingUser(await requireResearchCredits(sessionId), work);
}
