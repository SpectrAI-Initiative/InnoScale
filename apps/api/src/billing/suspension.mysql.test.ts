import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { SETUP_TIMEOUT_MS, describeMysql, setUpTestDatabase } from "@/lib/db/test-mysql";

/**
 * Billing account suspension against a real MySQL (migration 0011): the
 * columns, the audit entries in the ledger, and that the balance is untouched.
 * Runs only when TEST_DATABASE_URL is set (see src/lib/db/test-mysql.ts).
 */
describeMysql("billing account suspension (MySQL)", () => {
  let ledger: typeof import("@/lib/billing/ledger");
  let types: typeof import("@/lib/runtime/billing-contract/types");

  beforeAll(async () => {
    process.chdir(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../.."));
    process.env.AUTH_SECRET ??= "billing-test-secret-at-least-32-characters";
    await setUpTestDatabase("api_billing_suspension");
    const { db } = await import("@/lib/db");
    const { users } = await import("@/lib/db/schema");
    await db.insert(users).values([
      { id: "susp-user", email: "user@suspension.test", name: "U", passwordHash: "not-a-login" },
      { id: "susp-admin", email: "admin@suspension.test", name: "A", passwordHash: "not-a-login", role: "admin" },
    ]);
    ledger = await import("@/lib/billing/ledger");
    types = await import("@/lib/runtime/billing-contract/types");
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    const { closeDb } = await import("@/lib/db");
    await closeDb();
  });

  it("suspends and resumes without touching the balance, and records who did it", async () => {
    await ledger.grantCredits("susp-user", 500, { idempotencyKey: "grant-1", actorUserId: "susp-admin", reason: "test" });

    const suspended = await ledger.setBillingSuspension("susp-user", { suspended: true, actorUserId: "susp-admin", reason: "abuse" });
    expect(suspended.changed).toBe(true);
    const usage = await ledger.getUsage("susp-user");
    expect(usage.suspendedAt).toBe(suspended.suspendedAt);
    expect(usage.suspendedReason).toBe("abuse");
    expect(usage.balanceCredits).toBe(500);
    expect(() => ledger.assertNotSuspended(usage)).toThrow(types.BillingSuspendedError);
    // Every handler that maps an empty balance to 402 maps this one too.
    expect(() => ledger.assertNotSuspended(usage)).toThrow(types.InsufficientCreditsError);
    expect(await ledger.listSuspendedAccounts()).toEqual([{ userId: "susp-user", suspendedAt: suspended.suspendedAt, suspendedReason: "abuse" }]);

    const again = await ledger.setBillingSuspension("susp-user", { suspended: true, actorUserId: "susp-admin", reason: "again" });
    expect(again).toEqual({ changed: false, suspendedAt: suspended.suspendedAt });

    const resumed = await ledger.setBillingSuspension("susp-user", { suspended: false, actorUserId: "susp-admin", reason: "" });
    expect(resumed).toEqual({ changed: true, suspendedAt: null });
    const after = await ledger.getUsage("susp-user");
    expect(after.suspendedAt).toBeNull();
    expect(after.suspendedReason).toBeNull();
    expect(after.balanceCredits).toBe(500);
    expect(() => ledger.assertNotSuspended(after)).not.toThrow();
    expect(await ledger.listSuspendedAccounts()).toEqual([]);

    const audit = after.entries.filter((entry) => entry.kind === "account_suspended" || entry.kind === "account_resumed");
    expect(audit.map((entry) => [entry.kind, entry.deltaCredits, entry.actorUserId]).sort()).toEqual([
      ["account_resumed", 0, "susp-admin"],
      ["account_suspended", 0, "susp-admin"],
    ]);
  });

  it("needs a reason to suspend and a user that exists", async () => {
    await expect(ledger.setBillingSuspension("susp-user", { suspended: true, actorUserId: "susp-admin", reason: " " })).rejects.toThrow(/reason/);
    await expect(ledger.setBillingSuspension("nobody", { suspended: true, actorUserId: "susp-admin", reason: "r" })).rejects.toThrow("Billing user not found");
  });
});
