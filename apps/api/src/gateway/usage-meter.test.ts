import { describe, expect, it } from "vitest";
import { readSessionTokens, readSessionUsage, tokenDelta, totalTokens } from "./usage-meter";

describe("gateway usage meter", () => {
  it("reads cumulative token counters from an OpenCode session document", () => {
    const parsed = readSessionTokens({
      data: {
        tokens: { input: 4953, output: 8, reasoning: 195, cache: { read: 384, write: 0 } },
      },
    });
    expect(parsed).toEqual({
      input: 4953,
      output: 8,
      reasoning: 195,
      cache: { read: 384, write: 0 },
    });
  });

  it("reads the idle completion timestamp alongside cumulative tokens", () => {
    const parsed = readSessionUsage({
      data: {
        tokens: { input: 4953, output: 8, reasoning: 195, cache: { read: 384, write: 0 } },
        time: { created: 1000, updated: 5000, idle: 5001 },
        outcome: "succeeded",
      },
    });
    expect(parsed?.idle).toBe(5001);
    expect(totalTokens(parsed!.tokens)).toBe(5156);
    // Missing idle degrades to 0 rather than failing the whole settlement.
    expect(readSessionUsage({ data: { tokens: { input: 1 } } })?.idle).toBe(0);
    expect(readSessionUsage({ data: {} })).toBeNull();
  });

  it("returns null for malformed or missing token data", () => {
    expect(readSessionTokens(null)).toBeNull();
    expect(readSessionTokens({})).toBeNull();
    expect(readSessionTokens({ data: {} })).toBeNull();
    expect(readSessionTokens({ data: { tokens: { input: "x" } } })).toEqual({
      input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 },
    });
  });

  it("computes a non-negative per-turn delta", () => {
    const before = { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 0 } };
    const after = { input: 5000, output: 22, reasoning: 200, cache: { read: 394, write: 0 } };
    expect(tokenDelta(before, after)).toEqual({
      input: 4900, output: 2, reasoning: 195, cache: { read: 384, write: 0 },
    });
    // A reduced counter (e.g. session reset) never yields a negative charge.
    expect(tokenDelta(after, before)).toEqual({
      input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 },
    });
  });

  it("totals fresh input, output and reasoning but excludes cache re-reads", () => {
    // Matches the platform tariff base (usageTokens = input + output). Cache
    // re-reads are excluded because a session re-reads its whole history each
    // turn and would otherwise overcharge by orders of magnitude.
    expect(totalTokens({ input: 4953, output: 8, reasoning: 195, cache: { read: 384, write: 12 } }))
      .toBe(5156);
    expect(totalTokens({ input: 100, output: 20, reasoning: 5, cache: { read: 900000, write: 0 } }))
      .toBe(125);
  });
});
