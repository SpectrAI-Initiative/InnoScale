import { describe, expect, it } from "vitest";
import { billingPeriodId, tokensToCredits } from "./credits";

describe("credit conversion", () => {
  it.each([[0, 0], [1, 1], [19999, 1], [20000, 1], [20001, 2], [100000000, 5000]])(
    "converts %i tokens to %i credits", (tokens, credits) => {
      expect(tokensToCredits(tokens)).toBe(credits);
    },
  );
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid usage %s", (tokens) => {
      expect(() => tokensToCredits(tokens)).toThrow(RangeError);
    },
  );
  it("switches periods at Shanghai midnight", () => {
    expect(billingPeriodId(new Date("2026-11-30T15:59:59Z"))).toBe("2026-11");
    expect(billingPeriodId(new Date("2026-11-30T16:00:00Z"))).toBe("2026-12");
  });
});
