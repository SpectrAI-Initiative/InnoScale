import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getAgentRuntime, isOpencodeRuntime } from "./agent-runtime";

const original = process.env.AGENT_RUNTIME;

beforeEach(() => {
  delete process.env.AGENT_RUNTIME;
});

afterEach(() => {
  if (original === undefined) delete process.env.AGENT_RUNTIME;
  else process.env.AGENT_RUNTIME = original;
});

describe("getAgentRuntime", () => {
  it("defaults to opencode when the switch is unset or blank", () => {
    expect(getAgentRuntime()).toBe("opencode");
    expect(getAgentRuntime(undefined)).toBe("opencode");
    expect(getAgentRuntime("   ")).toBe("opencode");
  });

  it("allows opencode by name, ignoring case and surrounding space", () => {
    expect(getAgentRuntime("opencode")).toBe("opencode");
    expect(getAgentRuntime(" OpenCode ")).toBe("opencode");
  });

  it("rejects legacy and anything else instead of guessing an engine", () => {
    expect(() => getAgentRuntime("legacy")).toThrow(/AGENT_RUNTIME/);
    expect(() => getAgentRuntime("opencode-latest")).toThrow(/AGENT_RUNTIME/);
    expect(() => getAgentRuntime("1")).toThrow(/AGENT_RUNTIME/);
  });
});

describe("isOpencodeRuntime", () => {
  it("is true for the only remaining engine", () => {
    expect(isOpencodeRuntime()).toBe(true);
    process.env.AGENT_RUNTIME = "opencode";
    expect(isOpencodeRuntime()).toBe(true);
  });
});
