import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
vi.mock("@/lib/auth/server", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/billing/ledger", () => ({ grantCredits: vi.fn() }));
import { requireAdmin } from "@/lib/auth/server";
import { grantCredits } from "@/lib/billing/ledger";
import { POST } from "./route";
const request = (body: unknown) => new NextRequest("http://localhost/api/billing/admin/grants", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => { vi.clearAllMocks(); vi.mocked(requireAdmin).mockResolvedValue({ user: { id: "admin" } } as never); });
it("denies non-admin callers before mutations", async () => {
  vi.mocked(requireAdmin).mockResolvedValue(NextResponse.json({ error: "Forbidden" }, { status: 403 }));
  expect((await POST(request({}))).status).toBe(403);
  expect(grantCredits).not.toHaveBeenCalled();
});
it("rejects fractional credits", async () => {
  expect((await POST(request({ userId: "u1", credits: 0.1, reason: "test", idempotencyKey: "a" }))).status).toBe(400);
});
it("uses authenticated actor rather than caller supplied actor", async () => {
  await POST(request({ userId: "u1", credits: 5, reason: "test", idempotencyKey: "a", actorUserId: "evil" }));
  expect(grantCredits).toHaveBeenCalledWith("u1", 5, { actorUserId: "admin", reason: "test", idempotencyKey: "a" });
});
