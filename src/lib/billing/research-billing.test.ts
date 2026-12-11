import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Isolate the DB-backed owner lookup and the ledger write.
const { settleMock } = vi.hoisted(() => ({ settleMock: vi.fn(async () => undefined) }));
vi.mock("./ledger", () => ({
  ensurePeriodFreeGrant: vi.fn(async () => undefined),
  getUsage: vi.fn(async () => ({ balanceCredits: 5000, reservedCredits: 0, availableCredits: 5000 })),
  settleCompletedUsage: settleMock,
}));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: async () => [{ title: "测试研究", workspaceId: "ws-1", userId: "u1" }],
        }),
      }),
    }),
  },
}));
vi.mock("@/lib/db/schema", () => ({
  deepResearchSessions: { title: "title", workspaceId: "workspaceId", id: "id" },
  workspaces: { ownerUserId: "ownerUserId", id: "id" },
}));

import { withResearchBilling } from "./research";
import { meteredModel } from "./model";
import type { LanguageModelV3 } from "@ai-sdk/provider";

function modelWith(tokensEach: number) {
  const usage = { inputTokens: { total: tokensEach }, outputTokens: { total: 0 } };
  return {
    specificationVersion: "v3", provider: "test", modelId: "test", supportedUrls: {},
    doGenerate: vi.fn(async () => ({
      usage, content: [], warnings: [], finishReason: { unified: "stop", raw: undefined },
    })),
    doStream: vi.fn(),
  } as unknown as LanguageModelV3;
}

beforeEach(() => {
  vi.stubEnv("BILLING_ENFORCEMENT_ENABLED", "true");
  settleMock.mockClear();
});
afterEach(() => vi.unstubAllEnvs());

describe("withResearchBilling — one deferred charge per run", () => {
  it("settles the whole run once from summed tokens (not per-call ceils)", async () => {
    await withResearchBilling("session-1", async () => {
      // The wrapper installs a deferred meter via withBillingUser; just call
      // metered models inside the work — each records tokens, none commits.
      const m = meteredModel(modelWith(20001));
      await m.doGenerate({ prompt: [] });
      await m.doGenerate({ prompt: [] });
    });
    // Two 20001-token calls => round(40002 / 2000)/10 = 2.0, one ledger entry
    // (the whole run settles once instead of per-call charges).
    expect(settleMock).toHaveBeenCalledTimes(1);
    const [userId, id, usage] = settleMock.mock.calls[0] as unknown as [string, string, { tokens: number; credits: number }];
    expect(userId).toBe("u1");
    expect(id).toMatch(/^research-turn:session-1:/);
    expect(usage.tokens).toBe(40002);
    expect(usage.credits).toBe(2);
  });

  it("still settles tokens already spent when the run throws", async () => {
    await expect(withResearchBilling("session-2", async () => {
      const m = meteredModel(modelWith(5000));
      await m.doGenerate({ prompt: [] });
      throw new Error("run failed");
    })).rejects.toThrow("run failed");
    expect(settleMock).toHaveBeenCalledTimes(1);
    const [, , usage] = settleMock.mock.calls[0] as unknown as [string, string, { tokens: number; credits: number }];
    expect(usage.tokens).toBe(5000);
    expect(usage.credits).toBe(0.3);
  });
});
