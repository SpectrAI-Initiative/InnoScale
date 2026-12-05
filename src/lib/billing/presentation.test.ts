import { afterEach, describe, expect, it, vi } from "vitest";
import { subscriptionView, usageView } from "./presentation";

vi.mock("./database", () => ({
  billingDb: {
    select: () => ({
      from: () => ({
        where: () => Object.assign([], {
          groupBy: () => [],
          orderBy: () => ({ limit: () => [] }),
        }),
      }),
    }),
  },
}));

afterEach(() => vi.unstubAllEnvs());

describe("usage period and next grant", () => {
  it.each([
    ["true", "2027-01-01T23:59:59+08:00", "2026-12-31T16:00:00.000Z"],
    ["true", "2026-12-05T23:59:59+08:00", null],
    ["false", "2027-01-01T23:59:59+08:00", null],
  ])("reports the natural month with grant=%s and deadline=%s", async (enabled, until, nextGrantAt) => {
    vi.stubEnv("BILLING_FREE_GRANT_ENABLED", enabled);
    vi.stubEnv("BILLING_FREE_GRANT_UNTIL", until);
    const usage = await usageView("test-user", "period", undefined, new Date("2026-12-04T12:00:00+08:00"));

    expect(usage.period).toBe("2026-12");
    expect(usage.nextGrantAt).toBe(nextGrantAt);
  });
});

describe("subscription presentation", () => {
  it("does not expose platform AccessKeys or TokenHub model secrets", async () => {
    const subscription = await subscriptionView("test-user", new Date("2026-12-04T12:00:00+08:00"));
    expect(subscription).not.toHaveProperty("accessKey");
    expect(subscription).not.toHaveProperty("modelApiKey");
    expect(subscription).not.toHaveProperty("tokenHubKey");
    expect(JSON.stringify(subscription)).not.toMatch(/isk_|sk-|encrypted_secret|apiKeyId/i);
  });
});
