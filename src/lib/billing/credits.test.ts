import { describe, expect, it } from "vitest";
import { billingPeriodId, isCreditAmount, normalizeCredits, tokensToCredits } from "./credits";

describe("credit conversion", () => {
  // 1 credit = 20,000 tokens; round to one decimal, floor 0.1 for any non-zero usage.
  it.each([
    [0, 0],
    [1, 0.1],          // non-zero floor
    [1000, 0.1],       // nearest tenth = 0.1 (rounds up from 0.05)
    [999, 0.1],        // would round to 0.0 but floor applies
    [8000, 0.4],
    [10000, 0.5],
    [19999, 1.0],      // 0.99995 -> 1.0
    [20000, 1.0],
    [20001, 1.0],      // 1.00005 -> 1.0 (old ceil gave 2)
    [30000, 1.5],
    [40002, 2.0],
    [100000000, 5000],
  ])("converts %i tokens to %s credits", (tokens, credits) => {
    expect(tokensToCredits(tokens)).toBe(credits);
  });
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid usage %s", (tokens) => {
      expect(() => tokensToCredits(tokens)).toThrow(RangeError);
    },
  );
  it("never produces float drift in credit math", () => {
    expect(normalizeCredits(0.1 + 0.2)).toBe(0.3);
    expect(normalizeCredits(4999.9 - 0.3)).toBe(4999.6);
    expect(isCreditAmount(0.3)).toBe(true);
    expect(isCreditAmount(0.30000000000000004)).toBe(true); // tiny drift tolerated
    expect(isCreditAmount(0.300001)).toBe(false); // real excess precision rejected
    expect(isCreditAmount(1.25)).toBe(false);
    expect(isCreditAmount(-0.1)).toBe(true); // balance may be negative; precision is what matters
    expect(isCreditAmount(NaN)).toBe(false);
  });
  it("switches periods at Shanghai midnight", () => {
    expect(billingPeriodId(new Date("2026-11-30T15:59:59Z"))).toBe("2026-11");
    expect(billingPeriodId(new Date("2026-11-30T16:00:00Z"))).toBe("2026-12");
  });
});
