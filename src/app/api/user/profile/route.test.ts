import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  set: vi.fn(),
  where: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: {
    update: () => ({ set: mocks.set }),
    select: mocks.select,
  },
}));
vi.mock("@/lib/auth/server", () => ({
  requireAuth: mocks.auth,
  forbiddenResponse: (message: string) => NextResponse.json({ error: message }, { status: 403 }),
  toPublicUser: (user: Record<string, unknown>) => {
    const { id, name, avatar } = user;
    return { id, name, avatar };
  },
}));

import { PATCH } from "./route";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aKfkAAAAASUVORK5CYII=";

function patch(body: unknown) {
  return PATCH(new NextRequest("http://localhost/api/user/profile", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

describe("profile update", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: "current" }, session: { id: "browser-session" } });
    mocks.set.mockReturnValue({ where: mocks.where });
    mocks.select.mockReturnValue({
      from: () => ({ where: () => ({ limit: async () => [{ id: "current", name: "昵称", avatar: png }] }) }),
    });
  });

  it("requires a browser session for the current user", async () => {
    mocks.auth.mockResolvedValueOnce(NextResponse.json({}, { status: 401 }));
    expect((await patch({ name: "昵称" })).status).toBe(401);
    mocks.auth.mockResolvedValueOnce({ user: { id: "current" }, session: { id: "access-key" } });
    expect((await patch({ name: "昵称" })).status).toBe(403);
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it("updates only supported profile fields and returns the public profile", async () => {
    const response = await patch({ id: "another", name: " 昵称 ", avatar: png, role: "admin" });
    expect(response.status).toBe(200);
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith({ name: "昵称", avatar: png, updatedAt: expect.any(String) });
    expect(await response.json()).toEqual({ user: { id: "current", name: "昵称", avatar: png } });
  });

  it("accepts clearing the avatar and rejects false image content", async () => {
    expect((await patch({ avatar: null })).status).toBe(200);
    expect(mocks.set).toHaveBeenCalledWith({ avatar: null, updatedAt: expect.any(String) });
    expect((await patch({ avatar: "data:image/png;base64,YWJj" })).status).toBe(400);
    expect(mocks.set).toHaveBeenCalledTimes(1);
  });
});
