import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/lib/auth/server";

const mocks = vi.hoisted(() => ({
  canUseHighRiskExecution: vi.fn(),
  catalogRows: [] as unknown[],
  createAgentTools: vi.fn(),
  ensureProjectDefaultSkills: vi.fn(),
  requirePathAccess: vi.fn(),
  requireSkillAccess: vi.fn(),
  requireWorkspaceAccess: vi.fn(),
  skillRows: [] as unknown[],
  settleTurn: vi.fn(),
  consumeContinuation: vi.fn(),
  issueContinuation: vi.fn(),
  verifyContinuation: vi.fn(),
}));

vi.mock("ai", () => ({
  convertToModelMessages: vi.fn(async () => []),
  stepCountIs: vi.fn(() => "stop-condition"),
  streamText: vi.fn(() => ({
    toUIMessageStreamResponse: () => new Response("ok"),
  })),
}));
vi.mock("@/lib/runtime/billing-contract/default", async () => {
  const continuation = await import("@/lib/runtime/billing-contract/continuation");
  return {
    billingGate: {
      isEnforced: () => process.env.BILLING_ENFORCEMENT_ENABLED === "true",
      ensurePeriodGrant: vi.fn(),
      assertAdmissible: vi.fn(),
      assertAvailable: vi.fn(),
      runWithUser: (_userId: string, work: () => unknown, _reply?: unknown) => work(),
      guardRequest: (_req: unknown, handler: () => Promise<Response>) => handler(),
      requireResearchCredits: vi.fn(),
      withResearchBilling: (_id: string, work: () => Promise<unknown>) => work(),
    },
    usageMeter: {
      wrapModel: (model: unknown) => model,
      createReplyMeter: (attribution: unknown) => ({
        attribution,
        deferSettlement: true,
        started: vi.fn(),
        settled: vi.fn(),
        usage: () => ({ status: "settled", tokens: 20001, credits: 2 }),
      }),
      settleTurn: mocks.settleTurn,
      consumeContinuation: mocks.consumeContinuation,
      issueContinuation: (...args: Parameters<typeof continuation.issueContinuation>) => {
        mocks.issueContinuation(...args);
        return continuation.issueContinuation(...args);
      },
      verifyContinuation: (...args: Parameters<typeof continuation.verifyContinuation>) => {
        mocks.verifyContinuation(...args);
        return continuation.verifyContinuation(...args);
      },
      loadAgentReplyUsage: vi.fn(async (_u: string, _w: string, _s: string, messages: unknown) => messages),
      persistResearchUsage: vi.fn(async (_id: string, write: (usage: undefined) => unknown) => write(undefined)),
    },
  };
});
vi.mock("@/lib/ai/provider", () => ({
  isAIAvailable: () => true,
  getConfiguredModelWithProvider: vi.fn(async () => ({
    providerId: "openai",
    model: { modelId: "test-model" },
  })),
  getModelFromOverride: vi.fn(() => ({
    providerId: "openai",
    model: { modelId: "test-model" },
  })),
}));
vi.mock("@/lib/ai/tools", () => ({
  createAgentTools: mocks.createAgentTools,
}));
vi.mock("@/lib/ai/prompts", () => ({
  buildAgentSystemPrompt: () => "agent prompt",
  buildAgentLongSystemPrompt: () => "long prompt",
  buildPlanSystemPrompt: () => "plan prompt",
  buildAskSystemPrompt: () => "ask prompt",
  buildProgressNarrationSection: (locale?: string) => `\n[narration:${locale ?? "none"}]`,
}));
vi.mock("@/lib/ai/skill-prompt", () => ({
  buildSkillSystemPrompt: () => "skill prompt",
}));
vi.mock("@/lib/ai/runtime-capabilities", () => ({
  runtimeProviderSupportsTools: () => true,
}));
vi.mock("@/lib/db/default-skills", () => ({
  ensureProjectDefaultSkills: mocks.ensureProjectDefaultSkills,
}));
vi.mock("@/lib/db/skills-utils", () => ({
  parseSkillRow: (row: unknown) => row,
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => Object.assign(
          Promise.resolve(mocks.catalogRows),
          { limit: vi.fn(() => Promise.resolve(mocks.skillRows)) },
        )),
      })),
    })),
  },
}));
vi.mock("@/lib/auth/ownership", () => ({
  requirePathAccess: mocks.requirePathAccess,
  requireSkillAccess: mocks.requireSkillAccess,
  requireWorkspaceAccess: mocks.requireWorkspaceAccess,
}));
vi.mock("@/lib/auth/privileges", () => ({
  canUseHighRiskExecution: mocks.canUseHighRiskExecution,
}));

import { streamText } from "ai";
import { POST } from "./route";
import { usageMeter } from "@/lib/runtime/billing-contract/default";

function userAuth(): AuthContext {
  return {
    user: {
      id: "user-a",
      email: "user-a@example.com",
      name: "User A",
      role: "user",
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    session: {
      id: "session-a",
      expiresAt: "2027-01-01T00:00:00.000Z",
    },
    token: "token-a",
  };
}

function request(body: Record<string, unknown>): NextRequest {
  return new NextRequest("http://localhost/api/agent", {
    method: "POST",
    body: JSON.stringify({
      messages: [],
      workspaceId: "workspace-a",
      cwd: "/research/users/user-a/workspace/subdir",
      ...body,
    }),
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.stubEnv("BILLING_ENFORCEMENT_ENABLED", "false");
  vi.clearAllMocks();
  const auth = userAuth();
  mocks.canUseHighRiskExecution.mockReturnValue(false);
  mocks.createAgentTools.mockResolvedValue({});
  mocks.ensureProjectDefaultSkills.mockResolvedValue(undefined);
  mocks.requireWorkspaceAccess.mockResolvedValue({
    auth,
    workspace: {
      id: "workspace-a",
      folderPath: "/research/users/user-a/workspace",
    },
  });
  mocks.requirePathAccess.mockResolvedValue({ auth, canonicalPaths: [] });
  mocks.requireSkillAccess.mockResolvedValue({ auth, skill: { id: "skill-a" } });
  mocks.catalogRows = [];
  mocks.skillRows = [{
    id: "skill-a",
    isEnabled: true,
    workspaceId: "workspace-a",
    allowedTools: ["readFile"],
  }];
});

describe("POST /api/agent tool access context", () => {
  it.each([
    ["default", {}, undefined],
    ["plan", { mode: "plan" }, ["readFile", "listDirectory", "grep"]],
    ["ask", { mode: "ask" }, ["readFile", "listDirectory", "grep"]],
    ["skill", { skillId: "skill-a" }, ["readFile"]],
  ] as Array<[string, Record<string, unknown>, string[] | undefined]>)(
    "passes the selected workspace boundary in %s mode",
    async (_name, body, expectedAllowedTools) => {
      const response = await POST(request(body));

      expect(response.status).toBe(200);
      expect(mocks.canUseHighRiskExecution).toHaveBeenCalledWith(userAuth());
      expect(mocks.createAgentTools).toHaveBeenCalledWith(
        "/research/users/user-a/workspace/subdir",
        expectedAllowedTools,
        "workspace-a",
        undefined,
        false,
        {
          workspaceRoot: "/research/users/user-a/workspace",
          skillOwnerId: "user-a",
          allowHighRisk: false,
        },
      );
    },
  );
});

describe("POST /api/agent progress narration", () => {
  it.each([
    ["default", {}, "agent prompt"],
    ["plan", { mode: "plan" }, "plan prompt"],
    ["ask", { mode: "ask" }, "ask prompt"],
    ["skill", { skillId: "skill-a" }, "skill prompt"],
  ] as Array<[string, Record<string, unknown>, string]>)(
    "appends the narration section with the UI locale in %s mode",
    async (_name, body, basePrompt) => {
      const response = await POST(request({ ...body, uiLocale: "zh" }));

      expect(response.status).toBe(200);
      expect(vi.mocked(streamText)).toHaveBeenCalledWith(
        expect.objectContaining({ system: `${basePrompt}\n[narration:zh]` }),
      );
    },
  );

  it("ignores a non-string uiLocale", async () => {
    await POST(request({ uiLocale: 42 }));

    expect(vi.mocked(streamText)).toHaveBeenCalledWith(
      expect.objectContaining({ system: "agent prompt\n[narration:none]" }),
    );
  });
});

afterEach(() => vi.unstubAllEnvs());

type TestPart = { type: string; text?: string; finishReason?: string };
type StreamOptions = {
  experimental_transform: () => TransformStream<TestPart, TestPart>;
};

function latestTransform() {
  const options = vi.mocked(streamText).mock.lastCall?.[0] as unknown as StreamOptions;
  return options.experimental_transform();
}

async function runStream(parts: TestPart[]) {
  const source = new ReadableStream<TestPart>({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  return Array.fromAsync(source.pipeThrough(latestTransform()));
}

describe("Agent turn settlement", () => {
  beforeEach(() => {
    vi.stubEnv("BILLING_ENFORCEMENT_ENABLED", "true");
    vi.stubEnv("AUTH_SECRET", "test-secret-that-is-long-enough-for-continuation");
    mocks.consumeContinuation.mockResolvedValue(true);
  });

  it.each(["error", "abort"])("does not charge streamed text on %s", async type => {
    await POST(request({}));
    await runStream([{ type: "text-delta", text: "partial" }, { type }, { type: "finish", finishReason: "stop" }]);
    expect(mocks.settleTurn).not.toHaveBeenCalled();
  });

  it("does not charge a truncated reply or a tool-only batch", async () => {
    for (const reason of ["length", "tool-calls"]) {
      await POST(request({}));
      await runStream([{ type: "text-delta", text: "partial" }, { type: "finish", finishReason: reason }]);
    }
    expect(mocks.settleTurn).not.toHaveBeenCalled();
  });

  it("charges signed prior usage once on successful continuation", async () => {
    const scope = ["user-a", "workspace-a", "session-a"] as const;
    const priorId = "11111111-1111-4111-8111-111111111111";
    const receipt = usageMeter.issueContinuation([...scope], priorId, Date.now() + 60_000, 2, { tokens: 10000, credits: 1 });
    expect(usageMeter.verifyContinuation([...scope], priorId, receipt.replace(".10000.", ".1."))).toBeNull();

    const response = await POST(request({
      sessionId: "session-a",
      messages: [
        { id: priorId, role: "assistant", parts: [], metadata: { billingContinuation: receipt } },
        { id: "continue", role: "user", parts: [], metadata: { autoContinuation: true } },
      ],
    }));
    expect(response.status).toBe(200);
    await runStream([{ type: "text-delta", text: "complete" }, { type: "finish", finishReason: "stop" }]);
    expect(mocks.settleTurn).toHaveBeenCalledExactlyOnceWith(
      "user-a", expect.objectContaining({ agentWorkspaceId: "workspace-a" }),
      { tokens: 30001, credits: 3 }, expect.any(AbortSignal), "Agent · 未命名对话",
    );
  });
});
