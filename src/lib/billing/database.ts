import { drizzle } from "drizzle-orm/mysql2";
import { eq, sql } from "drizzle-orm";
import { createPool, db as businessDb, type Database } from "@/lib/db";
import { billingSubjects } from "./subjects";
import * as schema from "@/lib/db/schema";

const billingUrl = process.env.BILLING_DATABASE_URL?.trim();
export const usesSeparateBillingDatabase = Boolean(billingUrl);

// Lazy connection. With no dedicated endpoint existing installations still use
// the business connection and legacy migrations.
export const billingDb: Database = billingUrl
  ? drizzle(createPool(billingUrl), { schema, mode: "default" })
  : businessDb;

export async function ensureBillingSubject(userId: string) {
  if (!usesSeparateBillingDatabase) return;
  const [existing] = await billingDb.select({ id: billingSubjects.businessUserId })
    .from(billingSubjects).where(eq(billingSubjects.businessUserId, userId)).limit(1);
  if (existing) return;

  const [user] = await businessDb.select({ id: schema.users.id })
    .from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!user) throw new Error("Billing user not found");

  await billingDb.insert(billingSubjects).values({ businessUserId: user.id })
    .onDuplicateKeyUpdate({ set: { businessUserId: sql`${billingSubjects.businessUserId}` } });
}
