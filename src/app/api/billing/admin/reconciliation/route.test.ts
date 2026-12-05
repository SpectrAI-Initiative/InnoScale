import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
vi.mock("@/lib/auth/server", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/billing/ledger", () => ({ listPendingReservations: vi.fn(), reconcileReservation: vi.fn() }));
import { requireAdmin } from "@/lib/auth/server";
import { reconcileReservation } from "@/lib/billing/ledger";
import { GET, POST } from "./route";
const request = (body: unknown) => new NextRequest("http://localhost/api/billing/admin/reconciliation", { method: "POST", body: JSON.stringify(body) });
beforeEach(() => { vi.clearAllMocks(); vi.mocked(requireAdmin).mockResolvedValue({ user: { id: "admin" } } as never); });
it("protects pending reservations from ordinary callers", async () => {
  vi.mocked(requireAdmin).mockResolvedValue(NextResponse.json({ error: "Forbidden" }, { status: 403 }));
  expect((await GET(new NextRequest("http://localhost/api/billing/admin/reconciliation"))).status).toBe(403);
});
it("requires an audit reason before a refund", async () => {
  expect((await POST(request({ userId: "u1", reservationId: "r1", tokens: null }))).status).toBe(400);
  expect(reconcileReservation).not.toHaveBeenCalled();
});
it("uses authenticated actor for a verified refund", async () => {
  expect((await POST(request({ userId: "u1", reservationId: "r1", tokens: null, reason: "Provider confirmed no usage", actorUserId: "evil" }))).status).toBe(200);
  expect(reconcileReservation).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: "admin", tokens: null }));
});
