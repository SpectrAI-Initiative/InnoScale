import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("@/lib/auth/session-http", () => ({ withSessionAuth: vi.fn() }));
vi.mock("@/lib/billing/ledger", () => ({ ensurePeriodFreeGrant: vi.fn(), getUsage: vi.fn() }));
vi.mock("@/lib/billing/config", () => ({ freeGrantPolicy: () => ({ active: false }) }));

import { withSessionAuth } from "@/lib/auth/session-http";
import { ensurePeriodFreeGrant, getUsage } from "@/lib/billing/ledger";
import { GET } from "./route";

beforeEach(() => vi.clearAllMocks());

it("requires authentication", async () => {
  vi.mocked(withSessionAuth).mockResolvedValue(NextResponse.json({ error: "Unauthorized" }, { status: 401 }));
  expect((await GET(new NextRequest("http://localhost/api/billing/usage"))).status).toBe(401);
  expect(ensurePeriodFreeGrant).not.toHaveBeenCalled();
});

it("loads only authenticated user's balance and disables caching", async () => {
  vi.mocked(withSessionAuth).mockImplementation(async (_req, work) => work({ user: { id: "u1" } } as never));
  vi.mocked(getUsage).mockResolvedValue({ balanceCredits: 5000 } as never);
  const response = await GET(new NextRequest("http://localhost/api/billing/usage?userId=u2"));
  expect(getUsage).toHaveBeenCalledWith("u1");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect((await response.json()).balanceCredits).toBe(5000);
});
