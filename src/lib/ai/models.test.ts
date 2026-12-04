import { describe, expect, it } from "vitest";
import {
  isSelectableModel,
  modelSupportsVision,
  providerSupportsTools,
  providerSupportsVision,
  resolveSelectableModel,
  resolveRuntimeModel,
} from "./models";

describe("active model catalog", () => {
  it("maps legacy SciReasoner to Medium and Max to DeepSeek Pro", () => {
    const medium = { providerId: "deepseek", modelId: "deepseek-v4.1-flash" };
    expect(resolveRuntimeModel("scireasoner", "sci-reasoner")).toEqual(medium);
    expect(resolveRuntimeModel("scireasoner", "sci-reasoner-medium")).toEqual(medium);
    expect(resolveRuntimeModel("scireasoner", "sci-reasoner-max")).toEqual({
      providerId: "deepseek", modelId: "deepseek-v4-pro",
    });
  });

  it("lists the delivered SciReasoner and managed DeepSeek models", () => {
    expect(isSelectableModel("scireasoner", "sci-reasoner-medium")).toBe(true);
    expect(isSelectableModel("scireasoner", "sci-reasoner-max")).toBe(true);
    expect(isSelectableModel("deepseek", "deepseek-v4.1-flash")).toBe(true);
    expect(isSelectableModel("deepseek", "deepseek-v4-pro")).toBe(true);
    expect(isSelectableModel("deepseek", "deepseek-v3.2")).toBe(false);
    expect(isSelectableModel("openai", "gpt-4o")).toBe(false);
  });

  it("falls back to SciReasoner medium when a stored selection is archived", () => {
    expect(resolveSelectableModel("openai", "gpt-4o-mini")).toEqual({
      providerId: "scireasoner",
      modelId: "sci-reasoner-medium",
    });
    expect(resolveSelectableModel("deepseek", "deepseek-v4-pro")).toEqual({
      providerId: "deepseek",
      modelId: "deepseek-v4-pro",
    });
  });

  it("treats the active DeepSeek models as vision- and tool-capable", () => {
    expect(providerSupportsVision("deepseek")).toBe(true);
    expect(modelSupportsVision("deepseek", "deepseek-v4.1-flash")).toBe(true);
    expect(modelSupportsVision("deepseek", "deepseek-v4-pro")).toBe(true);
    expect(providerSupportsTools("deepseek")).toBe(true);
    expect(providerSupportsTools("openai")).toBe(false);
    expect(modelSupportsVision("unknown-provider", "unknown-model")).toBe(false);
  });
});
