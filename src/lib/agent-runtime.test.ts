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
  it("runs the legacy loop when the switch is unset or blank", () => {
    expect(getAgentRuntime()).toBe("legacy");
    expect(getAgentRuntime(undefined)).toBe("legacy");
    expect(getAgentRuntime("   ")).toBe("legacy");
  });

  it("allows each engine by name, ignoring case and surrounding space", () => {
    expect(getAgentRuntime("legacy")).toBe("legacy");
    expect(getAgentRuntime("opencode")).toBe("opencode");
    expect(getAgentRuntime(" OpenCode ")).toBe("opencode");
  });

  it("rejects anything else instead of guessing an engine", () => {
    expect(() => getAgentRuntime("opencode-latest")).toThrow(/AGENT_RUNTIME/);
    expect(() => getAgentRuntime("1")).toThrow(/AGENT_RUNTIME/);
  });
});

describe("isOpencodeRuntime", () => {
  it("hands /api/agent over only for the opencode engine", () => {
    expect(isOpencodeRuntime()).toBe(false);
    process.env.AGENT_RUNTIME = "legacy";
    expect(isOpencodeRuntime()).toBe(false);
    process.env.AGENT_RUNTIME = "opencode";
    expect(isOpencodeRuntime()).toBe(true);
  });
});
