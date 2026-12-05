import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "./route";

const mocks = vi.hoisted(() => ({ requireAuth: vi.fn(), requireWorkspaceAccess: vi.fn(), insertSkill: vi.fn() }));
vi.mock("@/lib/auth/server", () => ({ requireAuth: mocks.requireAuth }));
vi.mock("@/lib/auth/ownership", () => ({
  getOwnerUserIdForWrite: () => "user-a",
  requireWorkspaceAccess: mocks.requireWorkspaceAccess,
}));
vi.mock("@/lib/db/skills-insert", () => ({ insertSkill: mocks.insertSkill, parseSkillMd: vi.fn() }));
vi.mock("@/lib/db/skills-utils", () => ({ parseSkillRow: (row: unknown) => row }));
vi.mock("@/lib/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: () => [{ id: "imported" }] }) }) }) },
}));

function request(url: string, workspaceId?: string) {
  return new NextRequest("http://localhost/api/skills/skill-community-import", {
    method: "POST",
    body: JSON.stringify({ url, workspaceId }),
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SKILL_COMMUNITY_API_BASE", "https://catalog.example.test");
  mocks.requireAuth.mockResolvedValue({});
  mocks.requireWorkspaceAccess.mockResolvedValue({});
  mocks.insertSkill.mockResolvedValue("imported");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("imports from the configured community and persists under the current owner", async () => {
  const fetchMock = vi.fn(async () => Response.json({ name: "Example", systemPrompt: "Use examples." }));
  vi.stubGlobal("fetch", fetchMock);
  const response = await POST(request("https://catalog.example.test/team/example", "workspace-a"));
  expect(response.status).toBe(201);
  expect(fetchMock).toHaveBeenCalledWith("https://catalog.example.test/api/skills/team/example/raw",
    expect.objectContaining({ redirect: "manual" }));
  expect(mocks.insertSkill).toHaveBeenCalledWith(expect.objectContaining({ slug: "example" }), "workspace-a", "user-a");
});

it("rejects an unrelated community and never fetches its URL", async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  expect((await POST(request("https://other.example.test/team/example"))).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("returns configuration unavailable instead of trying the demo URL", async () => {
  vi.stubEnv("SKILL_COMMUNITY_API_BASE", "");
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  expect((await POST(request("team/example"))).status).toBe(503);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("denies import into a workspace before contacting the community", async () => {
  mocks.requireWorkspaceAccess.mockResolvedValue(NextResponse.json({}, { status: 403 }));
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  expect((await POST(request("team/example", "other-workspace"))).status).toBe(403);
  expect(fetchMock).not.toHaveBeenCalled();
});
