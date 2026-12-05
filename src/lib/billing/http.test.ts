import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@/lib/auth/session-http", () => ({
  withSessionAuth: vi.fn(async (_req: NextRequest, work: (auth: { user: { id: string } }) => Promise<unknown>) =>
    work({ user: { id: "u1" } })),
}));
vi.mock("./model", () => ({
  billingEnforced: vi.fn(() => false),
  withBillingUser: vi.fn((_userId: string, work: () => unknown) => work()),
}));
vi.mock("./ledger", () => ({
  ensurePeriodFreeGrant: vi.fn(),
  getUsage: vi.fn(),
}));

import { withSessionAuth } from "@/lib/auth/session-http";
import { billingEnforced, withBillingUser } from "./model";
import { billingRequest } from "./http";

describe("billingRequest", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(withSessionAuth).mockImplementation(async (_req, work) => work({ user: { id: "u1" } } as never));
    vi.mocked(billingEnforced).mockReturnValue(false);
    vi.mocked(withBillingUser).mockImplementation((_userId, work) => work());
  });

  it("always goes through session auth even when billing enforcement is off", async () => {
    const work = vi.fn(async () => "ok");
    await billingRequest(new NextRequest("http://localhost/api/agent"), work);
    expect(withSessionAuth).toHaveBeenCalledOnce();
    expect(withBillingUser).toHaveBeenCalledWith("u1", work);
    expect(work).toHaveBeenCalledOnce();
  });

  it("propagates session 401 without running billing work", async () => {
    const unauthorized = NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    vi.mocked(withSessionAuth).mockResolvedValue(unauthorized);
    const work = vi.fn(async () => "ok");
    const result = await billingRequest(new NextRequest("http://localhost/api/agent"), work);
    expect(result).toBe(unauthorized);
    expect(work).not.toHaveBeenCalled();
  });
});
