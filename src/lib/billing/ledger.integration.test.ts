import { beforeAll, afterAll, expect, it } from "vitest";
import { describeMysql, setUpTestDatabase, SETUP_TIMEOUT_MS } from "@/lib/db/test-mysql";

describeMysql("billing transactions", () => {
  let ledger: typeof import("./ledger");
  let database: typeof import("@/lib/db");
  beforeAll(async () => {
    process.env.AUTH_SECRET = "billing-test-secret-at-least-32-characters";
    await setUpTestDatabase("billing");
    database = await import("@/lib/db");
    const { users } = await import("@/lib/db/schema");
    await database.db.insert(users).values([
      { id: "billing-u1", email: "u1@billing.test", name: "U1", passwordHash: "not-a-login" },
      { id: "billing-u3", email: "u3@billing.test", name: "U3", passwordHash: "not-a-login" },
      { id: "billing-u2", email: "u2@billing.test", name: "U2", passwordHash: "not-a-login" },
    ]);
    ledger = await import("./ledger");
  }, SETUP_TIMEOUT_MS);
  afterAll(async () => { await database?.closeDb(); });
  it("serializes grants and reservations, isolates users, and settles once", async () => {
    const meta = { actorUserId: "billing-u1", reason: "integration test", idempotencyKey: "topup-1" };
    await Promise.all(Array.from({ length: 5 }, () => ledger.grantCredits("billing-u1", 5, meta)));
    expect((await ledger.getUsage("billing-u1")).balanceCredits).toBe(5);
    expect((await ledger.getUsage("billing-u2")).balanceCredits).toBe(0);
    const { readCreditLimitDetails } = await import("./client-notice");
    await expect(ledger.reserve("billing-u1", "above-balance", 6))
      .rejects.toThrow("Insufficient credits (available=5, required=6)");
    expect(readCreditLimitDetails("Insufficient credits (available=5, required=6)"))
      .toEqual({ available: 5, required: 6 });
    expect(await ledger.getUsage("billing-u1")).toMatchObject({ balanceCredits: 5, reservedCredits: 0 });

    expect((await ledger.getUsage("billing-u1")).entries).toEqual([expect.objectContaining({
      kind: "manual_topup", actorUserId: "billing-u1", deltaCredits: 5,
    })]);
    const results = await Promise.allSettled([
      ledger.reserve("billing-u1", "r1", 4), ledger.reserve("billing-u1", "r2", 4),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const id = results[0].status === "fulfilled" ? "r1" : "r2";
    await ledger.commit("billing-u1", id, 20001);
    await ledger.commit("billing-u1", id, 20001);
    expect(await ledger.getUsage("billing-u1")).toMatchObject({ balanceCredits: 3, reservedCredits: 0 });
    await expect(ledger.commit("billing-u2", id, 1)).rejects.toThrow();
    await ledger.reserve("billing-u1", "r3", 3);
    await ledger.refund("billing-u1", "r3");
    await ledger.refund("billing-u1", "r3");
    expect(await ledger.getUsage("billing-u1")).toMatchObject({ balanceCredits: 3, reservedCredits: 0 });
  });
  it("attributes a multi-call reply to its owner and totals actual ledger charges once", async () => {
    const { createAgentReplyMeter, loadAgentReplyUsage } = await import("./agent-reply-usage");
    const scope = {
      agentRunId: "236ecf50-7baa-42b8-9d83-48fca29073ba",
      agentWorkspaceId: "workspace",
      agentSessionId: "session",
    };
    const meter = createAgentReplyMeter(scope);
    const reply = { id: scope.agentRunId, role: "assistant", parts: [],
      metadata: { billingUsage: { status: "settled", tokens: 99, credits: 99 }, other: true } } as const;
    const messages = [{ ...reply, parts: [] }, { id: "old", role: "assistant" as const, parts: [] }];
    await ledger.grantCredits("billing-u1", 5, { actorUserId: "billing-u1", reason: "reply test", idempotencyKey: "reply-test" });
    for (const id of ["reply-call-1", "reply-call-2"]) {
      await ledger.reserve("billing-u1", id, 1, scope);
      meter.started(id);
    }
    await expect(ledger.reserve("billing-u1", "reply-call-1", 1, { ...scope, agentSessionId: "different" })).rejects.toThrow("Reservation conflict");
    await ledger.commit("billing-u1", "reply-call-1", 10000);
    meter.settled("reply-call-1", 10000, 1);
    const load = (user = "billing-u1", workspace = "workspace", session = "session") =>
      loadAgentReplyUsage(user, workspace, session, messages);
    expect((await load())[0].metadata).toEqual({ other: true, billingUsage: { status: "pending" } });
    expect(meter.usage()).toEqual({ status: "pending" });
    await ledger.commit("billing-u1", "reply-call-2", 10000);
    await ledger.commit("billing-u1", "reply-call-2", 10000);
    meter.settled("reply-call-2", 10000, 1);
    expect(meter.usage()).toEqual({ status: "settled", tokens: 20000, credits: 2 });
    const restored = await load();
    expect(restored[0].metadata).toEqual({ other: true, billingUsage: meter.usage() });
    expect(restored[1].metadata).toBeUndefined();
    for (const result of [await load("billing-u2"), await load("billing-u1", "another"), await load("billing-u1", "workspace", "another")]) {
      expect(result[0].metadata).toEqual({ other: true });
    }
  });
  it("grants once per Shanghai month, issues user-bound AK and stops after deadline", async () => {
    process.env.BILLING_FREE_GRANT_ENABLED = "true";
    process.env.BILLING_FREE_GRANT_UNTIL = "2026-12-31T23:59:59+08:00";
    process.env.BILLING_PERIOD_FREE_CREDITS = "5000";
    const now = new Date("2026-11-15T00:00:00Z");
    const grants = await Promise.all(Array.from({ length: 4 }, () => ledger.ensurePeriodFreeGrant("billing-u2", now)));
    expect(grants.filter(grant => grant.granted)).toHaveLength(1);
    expect((await ledger.getUsage("billing-u2")).balanceCredits).toBe(5000);
    await ledger.ensurePeriodFreeGrant("billing-u3", now);
    for (const userId of ["billing-u2", "billing-u3"]) {
      const usage = await ledger.getUsage(userId);
      expect(usage.balanceCredits * usage.tokensPerCredit).toBe(100_000_000);
      expect(usage.entries).toEqual([expect.objectContaining({ userId, kind: "period_free_grant", deltaCredits: 5000 })]);
    }
    const token = grants.find(grant => grant.accessKey)?.accessKey;
    expect(token).toMatch(/^isk_/);
    const { NextRequest } = await import("next/server");
    const { getAuthContext } = await import("@/lib/auth/server");
    process.env.AUTH_MODE = "local";
    const auth = await getAuthContext(new NextRequest("http://localhost/api/billing/usage?userId=billing-u1", { headers: { Authorization: `Bearer ${token}` } }));
    expect(auth?.user.id).toBe("billing-u2");
    expect(await getAuthContext(new NextRequest("http://localhost/api/billing/usage", { headers: { Authorization: `Bearer ${token}x` } }))).toBeNull();
    await ledger.ensurePeriodFreeGrant("billing-u2", new Date("2027-01-01T00:00:00Z"));
    expect((await ledger.getUsage("billing-u2")).balanceCredits).toBe(5000);
    process.env.BILLING_FREE_GRANT_ENABLED = "false";
    process.env.BILLING_ENFORCEMENT_ENABLED = "true";
    await ledger.reserve("billing-u2", "consume-grant", 5000);
    await ledger.commit("billing-u2", "consume-grant", 100_000_000);
    const agent = await import("@/app/api/agent/route");
    const researchSessions = await import("@/app/api/deep-research/sessions/route");
    const research = await import("@/app/api/deep-research/sessions/[id]/run/route");
    const request = (path: string) => new NextRequest("http://localhost" + path, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    expect((await agent.POST(request("/api/agent"))).status).toBe(402);
    const createResearch = await researchSessions.POST(request("/api/deep-research/sessions"));
    expect(createResearch.status).toBe(402);
    expect(await createResearch.json()).toEqual({ error: "Insufficient credits" });
    expect((await research.POST(request("/api/deep-research/sessions/r/run"), { params: Promise.resolve({ id: "r" }) })).status).toBe(402);
    delete process.env.BILLING_ENFORCEMENT_ENABLED;
    delete process.env.BILLING_FREE_GRANT_ENABLED;
    delete process.env.BILLING_FREE_GRANT_UNTIL;
    delete process.env.BILLING_PERIOD_FREE_CREDITS;
  });

  it("shows real usage by Shanghai date without leaking other users' rows or AccessKeys", async () => {
    const { billingLedger } = await import("@/lib/db/schema");
    const { subscriptionView, usageView } = await import("./presentation");
    await database.db.insert(billingLedger).values([
      { id: "qa-nov-last", userId: "billing-u3", idempotencyKey: "qa-nov-last", kind: "usage", deltaCredits: -4, balanceCredits: 4996, tokens: 70000, createdAt: "2026-11-30 15:59:59" },
      { id: "qa-dec-first", userId: "billing-u3", idempotencyKey: "qa-dec-first", kind: "usage", deltaCredits: -2, balanceCredits: 4994, tokens: 30000, createdAt: "2026-11-30T16:00:00.000Z" },
      { id: "qa-other", userId: "billing-u1", idempotencyKey: "qa-other", kind: "usage", deltaCredits: -1, balanceCredits: 2, tokens: 100, createdAt: "2026-11-30T16:00:00.000Z" },
    ]);
    const now = new Date("2026-12-01T00:00:00Z");
    const usage = await usageView("billing-u3", "period", undefined, now);
    expect(usage.usedCredits).toBe(2);
    expect(usage.usedTokens).toBe(30000);
    expect(usage.ledger.map(row => row.id)).toEqual(["qa-dec-first"]);
    expect(usage.trend).toEqual([{ label: "12-01", credits: 2, tokens: 30000 }]);
    const lastWeek = await usageView("billing-u3", "7d", undefined, now);
    expect(lastWeek.trend).toContainEqual({ label: "11-30", credits: 4, tokens: 70000 });
    expect(lastWeek.usedCredits).toBe(2);
    const subscription = await subscriptionView("billing-u3", now);
    expect(subscription.accessKey).toMatchObject({ status: "assigned", masked: /^isk_.+…$/ });
    expect(subscription.accessKey).not.toHaveProperty("encryptedToken");
  });

});
