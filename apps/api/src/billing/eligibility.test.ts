import { beforeEach, describe, expect, it, vi } from "vitest";
import { InsufficientCreditsError } from "@/lib/runtime/billing-contract/types";
import { billingRefusalBody, checkBillingEligibility, suspendedRefusalBody } from "./eligibility";

const ensurePeriodFreeGrant = vi.fn();
const getUsage = vi.fn();
const ensureModelApiKeyForUser = vi.fn();

vi.mock("@/lib/billing/ledger", () => ({
  ensurePeriodFreeGrant: (...args: unknown[]) => ensurePeriodFreeGrant(...args),
  getUsage: (...args: unknown[]) => getUsage(...args),
}));

vi.mock("@/lib/billing/model-api-keys", () => ({
  ensureModelApiKeyForUser: (...args: unknown[]) => ensureModelApiKeyForUser(...args),
}));

const auth = {
  user: { id: "user-1", email: "u@example.com", name: "U" },
} as never;

describe("checkBillingEligibility", () => {
  beforeEach(() => {
    process.env.BILLING_ENFORCEMENT_ENABLED = "true";
    ensurePeriodFreeGrant.mockReset().mockResolvedValue(undefined);
    getUsage.mockReset().mockResolvedValue({ balanceCredits: 50, availableCredits: 50 });
    ensureModelApiKeyForUser.mockReset().mockResolvedValue(undefined);
  });

  it("returns null when the ledger admits the user", async () => {
    await expect(
      checkBillingEligibility({
        auth,
        workspaceId: "ws-1",
        productSessionId: "ses-1",
      }),
    ).resolves.toBeNull();
    expect(ensurePeriodFreeGrant).toHaveBeenCalledWith("user-1");
    expect(getUsage).toHaveBeenCalledWith("user-1");
  });

  it("skips the ledger when enforcement is off", async () => {
    process.env.BILLING_ENFORCEMENT_ENABLED = "false";
    await expect(
      checkBillingEligibility({
        auth,
        workspaceId: "ws-1",
        productSessionId: "ses-1",
      }),
    ).resolves.toBeNull();
    expect(ensurePeriodFreeGrant).not.toHaveBeenCalled();
  });

  it("returns 402 with a Credit billing block when balance is exhausted", async () => {
    getUsage.mockResolvedValue({ balanceCredits: 0, availableCredits: 0 });

    const refusal = await checkBillingEligibility({
      auth,
      workspaceId: "ws-1",
      productSessionId: "ses-1",
    });

    expect(refusal).toMatchObject({
      status: 402,
      body: {
        code: "billing_rejected",
        billing: {
          status: "insufficient",
          currency: "Credit",
          balance: "0",
          rechargeUrl: "/workspace/ws-1?view=settings",
        },
      },
    });
  });

  it("maps InsufficientCreditsError from grant into the same 402 shape", async () => {
    ensurePeriodFreeGrant.mockRejectedValue(new InsufficientCreditsError());
    getUsage.mockResolvedValue({ balanceCredits: 0, availableCredits: 0 });

    await expect(
      checkBillingEligibility({
        auth,
        workspaceId: "ws-1",
        productSessionId: "ses-1",
      }),
    ).resolves.toMatchObject({ status: 402, body: { code: "billing_rejected" } });
  });
});

describe("billingRefusalBody", () => {
  it("keeps Credit as the display unit and a settings recharge path", () => {
    expect(billingRefusalBody({ balanceCredits: 12, workspaceId: "abc" })).toMatchObject({
      code: "billing_rejected",
      billing: {
        status: "insufficient",
        balance: "12",
        currency: "Credit",
        rechargeUrl: "/workspace/abc?view=settings",
      },
    });
  });

});

describe("a suspended billing account", () => {
  beforeEach(() => {
    process.env.BILLING_ENFORCEMENT_ENABLED = "true";
    ensurePeriodFreeGrant.mockReset().mockResolvedValue(undefined);
    ensureModelApiKeyForUser.mockReset().mockResolvedValue(undefined);
  });

  it("is refused with 402 billing_rejected whatever its balance, and says it is suspended", async () => {
    getUsage.mockReset().mockResolvedValue({
      balanceCredits: 5000, availableCredits: 5000,
      suspendedAt: "2026-12-11T02:00:00.000Z", suspendedReason: "abuse",
    });
    const refusal = await checkBillingEligibility({ auth, workspaceId: "ws-1", productSessionId: "ses-1" });
    expect(refusal).toEqual({
      status: 402,
      body: suspendedRefusalBody({ suspendedAt: "2026-12-11T02:00:00.000Z", workspaceId: "ws-1" }),
    });
    const body = refusal!.body as { code: string; billing: Record<string, unknown> };
    expect(body.code).toBe("billing_rejected");
    expect(body.billing).toMatchObject({ status: "suspended", reason: "account_suspended", since: "2026-12-11T02:00:00.000Z" });
    // The reason an administrator typed is for administrators; the user is not shown it.
    expect(JSON.stringify(body)).not.toContain("abuse");
    expect(ensureModelApiKeyForUser).not.toHaveBeenCalled();
  });

  it("is not refused once resumed", async () => {
    getUsage.mockReset().mockResolvedValue({ balanceCredits: 50, availableCredits: 50, suspendedAt: null, suspendedReason: null });
    await expect(checkBillingEligibility({ auth, workspaceId: "ws-1", productSessionId: "ses-1" })).resolves.toBeNull();
  });
});
