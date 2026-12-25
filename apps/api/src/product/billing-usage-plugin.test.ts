import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";

const { getSessionSettledUsageMock, getSessionsSettledUsageMock } = vi.hoisted(() => ({
  getSessionSettledUsageMock: vi.fn(),
  getSessionsSettledUsageMock: vi.fn(),
}));

vi.mock("@/lib/billing/ledger", () => ({
  ensurePeriodFreeGrant: vi.fn(),
  getSessionSettledUsage: getSessionSettledUsageMock,
  getSessionsSettledUsage: getSessionsSettledUsageMock,
}));

vi.mock("@/lib/billing/presentation", () => ({
  subscriptionView: vi.fn(),
  usageView: vi.fn(),
}));

import { billingUsagePlugin } from "./billing-usage-plugin";

const AUTH: AuthContext = {
  user: {
    id: "u-1",
    email: "alice@example.com",
    name: "Alice",
    role: "user",
    isActive: true,
    lastLoginAt: null,
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:00:00Z",
  },
  session: { id: "sess-1", expiresAt: "2027-01-01T00:00:00Z" },
  token: "tok-1",
};

describe("billingUsagePlugin /api/billing/session-usage", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("queries multiple OpenCode sessions via ?sessions= and returns bySession map", async () => {
    getSessionsSettledUsageMock.mockResolvedValue({
      tokens: 6200,
      credits: 0.4,
      turns: [
        { sessionId: "oc_new", tokens: 1200, credits: 0.1, at: "2026-12-25T01:00:00Z" },
        { sessionId: "oc_old", tokens: 1000, credits: 0.1, at: "2026-12-25T00:20:00Z" },
        { sessionId: "oc_old", tokens: 4000, credits: 0.2, at: "2026-12-25T00:10:00Z" },
      ],
      bySession: {
        oc_old: [
          { tokens: 1000, credits: 0.1, at: "2026-12-25T00:20:00Z" },
          { tokens: 4000, credits: 0.2, at: "2026-12-25T00:10:00Z" },
        ],
        oc_new: [{ tokens: 1200, credits: 0.1, at: "2026-12-25T01:00:00Z" }],
      },
    });

    const app = Fastify();
    await app.register(billingUsagePlugin, { authenticate: async () => AUTH });
    const res = await app.inject({
      method: "GET",
      url: "/api/billing/session-usage?sessions=oc_old,oc_new",
    });

    expect(res.statusCode).toBe(200);
    expect(getSessionsSettledUsageMock).toHaveBeenCalledWith("u-1", ["oc_old", "oc_new"]);
    const body = res.json();
    expect(body.bySession.oc_old).toHaveLength(2);
    expect(body.bySession.oc_new).toHaveLength(1);
    await app.close();
  });

  it("keeps single ?session= queries backward compatible", async () => {
    getSessionSettledUsageMock.mockResolvedValue({
      tokens: 1200,
      credits: 0.1,
      turns: [{ sessionId: "oc_only", tokens: 1200, credits: 0.1, at: "2026-12-25T01:00:00Z" }],
      bySession: { oc_only: [{ tokens: 1200, credits: 0.1, at: "2026-12-25T01:00:00Z" }] },
    });

    const app = Fastify();
    await app.register(billingUsagePlugin, { authenticate: async () => AUTH });
    const res = await app.inject({
      method: "GET",
      url: "/api/billing/session-usage?session=oc_only",
    });

    expect(res.statusCode).toBe(200);
    expect(getSessionSettledUsageMock).toHaveBeenCalledWith("u-1", "oc_only");
    await app.close();
  });
});
