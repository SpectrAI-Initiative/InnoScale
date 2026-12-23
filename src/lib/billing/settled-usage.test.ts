import { describe, expect, it, vi } from "vitest";

// ledger.ts loads the billing DB at module scope; stub it so the pure
// summarizer can be tested without a database.
vi.mock("./database", () => ({
  billingDb: { select: () => ({ from: () => ({ where: () => ({ orderBy: () => [] }) }) }) },
  ensureBillingSubject: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: { select: () => ({ from: () => ({ where: () => [] }) }) } }));

import { settledCreditsForRow, summarizeSettledTurns } from "./ledger";

describe("summarizeSettledTurns (authoritative chat compute)", () => {
  it("keeps each gateway-settled turn at one decimal and sums cleanly", () => {
    const result = summarizeSettledTurns([
      { credits: 1.0, tokens: 20000, at: "2026-12-14T03:12:21.000Z" },
      { credits: 0.3, tokens: 5999, at: "2026-12-14T02:00:00.000Z" },
    ]);
    expect(result.credits).toBe(1.3);
    expect(result.tokens).toBe(25999);
    expect(result.turns).toHaveLength(2);
    expect(result.turns[0].credits).toBe(1.0);
  });

  it("never turns real usage into 0.0 and strips float drift", () => {
    const result = summarizeSettledTurns([
      { credits: 0.30000000000000004, tokens: 6000, at: "t1" },
    ]);
    expect(result.turns[0].credits).toBe(0.3);
    expect(result.credits).toBe(0.3);
    expect(result.credits).toBeGreaterThan(0);
  });

  it("handles empty and null-token rows without NaN", () => {
    expect(summarizeSettledTurns([])).toEqual({ tokens: 0, credits: 0, turns: [] });
    const result = summarizeSettledTurns([{ credits: 0.1, tokens: null, at: null }]);
    expect(result.tokens).toBe(0);
    expect(result.credits).toBe(0.1);
    expect(result.turns[0].at).toBe("");
  });

  it("clamps negative or fractional credit rows to a clean non-negative tenth", () => {
    const result = summarizeSettledTurns([
      { credits: -1.0, tokens: 5000, at: "a" },  // a refund-like row, if any
      { credits: 0.06, tokens: 1000, at: "b" },
    ]);
    expect(result.turns[0].credits).toBe(0);
    expect(result.turns[1].credits).toBe(0.1);
    expect(Number.isFinite(result.credits)).toBe(true);
  });

  it("recomputes one-decimal credits from exact tokens for legacy bigint rows", () => {
    expect(settledCreditsForRow({ credits: 3, tokens: 62005 })).toBe(3.1);
    expect(settledCreditsForRow({ credits: 4, tokens: 86335 })).toBe(4.3);
    expect(settledCreditsForRow({ credits: 0, tokens: 1063 })).toBe(0.1);
    expect(settledCreditsForRow({ credits: 0.2, tokens: null })).toBe(0.2);
    expect(settledCreditsForRow({ credits: -1, tokens: 5000 })).toBe(0.3);
  });
});
