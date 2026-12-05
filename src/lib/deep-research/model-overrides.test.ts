import { describe, expect, it, vi } from "vitest";

async function importWithEnv(env: Record<string, string>) {
  vi.resetModules();
  vi.doMock("@/lib/ai/provider-env", () => ({
    getCurrentEnv: () => env,
  }));
  return import("./model-overrides");
}

describe("deep research model overrides", () => {
  it("prefers the SciReasoner Max alias for final-report packaging", async () => {
    const mod = await importWithEnv({
      DEEPSEEK_API_KEY: "test-key",
    });

    const overrides = mod.getDefaultDeepResearchModelOverrides({
      provider: "scireasoner",
      modelId: "sci-reasoner-medium",
    });

    expect(overrides?.research_asset_reuse_specialist).toEqual({
      provider: "scireasoner",
      modelId: "sci-reasoner-max",
    });
  });

  it("does not force an override when no preferred long-form provider is configured", async () => {
    const mod = await importWithEnv({});

    const overrides = mod.getDefaultDeepResearchModelOverrides({
      provider: "openai",
      modelId: "gpt-4.1",
    });

    expect(overrides).toBeUndefined();
  });
});
