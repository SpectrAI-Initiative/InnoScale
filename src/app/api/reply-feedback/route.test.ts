import { NextRequest, NextResponse } from "next/server";
import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { describeMysql, setUpTestDatabase, SETUP_TIMEOUT_MS } from "@/lib/db/test-mysql";

vi.mock("@/lib/auth/ownership", () => ({
  requireWorkspaceAccess: async (request: NextRequest) => request.headers.get("x-test-user") === "feedback-owner"
    ? { workspace: { ownerUserId: "feedback-owner" }, auth: { user: { id: "feedback-owner" } } }
    : NextResponse.json({}, { status: 403 }),
}));
vi.mock("@/lib/storage/agent-history", () => ({
  HISTORY_ID_RE: /^[a-z0-9-]+$/,
  historyOwnerId: (workspace: { ownerUserId: string }) => workspace.ownerUserId,
  getAgentHistoryStore: () => ({ getSession: async () => ({
    messages: [{ id: "reply-1", role: "assistant", parts: [{ type: "text", text: "Answer" }] }],
  }) }),
}));

describeMysql("reply feedback", () => {
  let route: typeof import("./route");
  let database: typeof import("@/lib/db");
  beforeAll(async () => {
    await setUpTestDatabase("reply_feedback");
    database = await import("@/lib/db");
    const { users } = await import("@/lib/db/schema");
    await database.db.insert(users).values({ id: "feedback-owner", email: "feedback-owner@example.test", name: "Owner", passwordHash: "unused" });
    route = await import("./route");
  }, SETUP_TIMEOUT_MS);
  afterAll(async () => { await database?.closeDb(); });

  function request(user: string, body?: unknown) {
    return new NextRequest("http://localhost/api/reply-feedback?source=agent&workspaceId=workspace-1&sessionId=session-1", {
      method: body ? "PUT" : "GET",
      headers: { "x-test-user": user, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it("persists exactly one vote, updates its reason, and supports explicit withdrawal", async () => {
    const user = "feedback-owner";
    expect((await route.PUT(request(user, { replyId: "fake-reply", vote: "up" }))).status).toBe(404);
    expect((await route.PUT(request("other", { replyId: "reply-1", vote: "up" }))).status).toBe(403);
    expect((await route.GET(request("other"))).status).toBe(403);
    for (const entry of [{ vote: "up" }, { vote: "up" }, { vote: "down", reason: "inaccurate" }]) {
      expect((await route.PUT(request(user, { replyId: "reply-1", ...entry }))).status).toBe(200);
    }
    expect(await (await route.GET(request(user))).json()).toEqual({
      feedback: { "reply-1": { vote: "down", reason: "inaccurate" } },
    });
    expect((await route.PUT(request(user, { replyId: "reply-1", vote: null }))).status).toBe(200);
    expect(await (await route.GET(request(user))).json()).toEqual({ feedback: {} });
  });
});
