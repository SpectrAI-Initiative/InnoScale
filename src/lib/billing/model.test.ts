import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV3 } from "@ai-sdk/provider";
vi.mock("./ledger", () => ({ reserve: vi.fn(), commit: vi.fn(), ensurePeriodFreeGrant: vi.fn() }));
import { commit, reserve } from "./ledger";
import { meteredModel, withBillingUser } from "./model";
const usage = { inputTokens: { total: 20000 }, outputTokens: { total: 1 } };
function fakeModel(resultUsage = usage) {
  return { specificationVersion: "v3", provider: "test", modelId: "test", supportedUrls: {},
    doGenerate: vi.fn(async () => ({ usage: resultUsage, content: [], warnings: [], finishReason: { unified: "stop", raw: undefined } })),
    doStream: vi.fn(),
  } as unknown as LanguageModelV3;
}
beforeEach(() => { vi.stubEnv("BILLING_ENFORCEMENT_ENABLED", "true"); vi.clearAllMocks(); });
afterEach(() => vi.unstubAllEnvs());
describe("metered model", () => {
  it("requires a user before provider execution", async () => {
    const model = fakeModel();
    await expect(meteredModel(model).doGenerate({ prompt: [] })).rejects.toThrow("Missing billing");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("reserves before execution and commits real token usage", async () => {
    const model = fakeModel();
    await withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }));
    expect(reserve).toHaveBeenCalledWith("u1", expect.any(String), expect.any(Number));
    expect(commit).toHaveBeenCalledWith("u1", expect.any(String), 20001);
  });
  it("does not invoke provider when reservation fails", async () => {
    vi.mocked(reserve).mockRejectedValueOnce(new Error("Insufficient credits"));
    const model = fakeModel();
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("Insufficient");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("surfaces missing usage without settling the hold", async () => {
    const model = fakeModel({ inputTokens: { total: undefined }, outputTokens: { total: 0 } } as unknown as typeof usage);
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("omitted usage");
    expect(commit).not.toHaveBeenCalled();
  });
});
