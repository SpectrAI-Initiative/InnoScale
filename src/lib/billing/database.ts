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

/** Columns the code reads from the dedicated billing database that `drizzle-billing/` added after 0000. */
const REQUIRED_BILLING_COLUMNS: ReadonlyArray<readonly [table: string, column: string, file: string]> = [
  ["billing_accounts", "suspended_at", "0002_billing_account_suspension.sql"],
  ["billing_accounts", "suspended_reason", "0002_billing_account_suspension.sql"],
];

/**
 * The dedicated billing database is not migrated at start (only the business
 * one is). Started against one that lacks a column the code reads, every
 * billing query would fail, and with it every admission check. Refuse to start
 * instead, saying what to run. Nothing to check without a dedicated database:
 * `drizzle/` has migrated the business one already.
 */
export async function assertBillingSchema(): Promise<void> {
  if (!usesSeparateBillingDatabase) return;
  const rows = await billingDb.execute(sql`
    SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'billing_accounts'`);
  const present = new Set(((rows as unknown as [Array<{ t: string; c: string }>])[0] ?? []).map((row) => `${row.t}.${row.c}`));
  const missing = REQUIRED_BILLING_COLUMNS.filter(([table, column]) => !present.has(`${table}.${column}`));
  if (missing.length === 0) return;
  throw new Error(
    `The billing database (BILLING_DATABASE_URL) lacks ${missing.map(([t, c]) => `${t}.${c}`).join(", ")} ` +
    `(drizzle-billing/${[...new Set(missing.map(([, , file]) => file))].join(", ")}). Apply it first: ` +
    "DATABASE_URL=... BILLING_DATABASE_URL=... node scripts/migrate-billing-instance.mjs --init",
  );
}
