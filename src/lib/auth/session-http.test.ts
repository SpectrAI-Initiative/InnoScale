import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("./server", () => ({
  requireAuth: vi.fn(),
}));

import { requireAuth } from "./server";
import { withSessionAuth } from "./session-http";

describe("withSessionAuth", () => {
  beforeEach(() => {
    vi.mocked(requireAuth).mockReset();
  });

  it("returns 401 from requireAuth without running work", async () => {
    const unauthorized = NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    vi.mocked(requireAuth).mockResolvedValue(unauthorized);
    const work = vi.fn(async () => "ok");
    const result = await withSessionAuth(new NextRequest("http://localhost/api/x"), work);
    expect(result).toBe(unauthorized);
    expect(work).not.toHaveBeenCalled();
  });

  it("passes the login session into work", async () => {
    const auth = { user: { id: "u1" }, session: { id: "s1", expiresAt: "2099-01-01T00:00:00.000Z" }, token: "t" };
    vi.mocked(requireAuth).mockResolvedValue(auth as never);
    const result = await withSessionAuth(new NextRequest("http://localhost/api/x"), async (session) => {
      expect(session.user.id).toBe("u1");
      return "ok";
    });
    expect(result).toBe("ok");
  });
});
