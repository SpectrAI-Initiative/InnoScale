import { expect, it, vi } from "vitest";
import { settleCompletedUsage } from "./ledger";
import { getPaperUsage, withPaperUsage } from "./paper-usage";

vi.mock("./ledger", () => ({ settleCompletedUsage: vi.fn() }));

it("rounds the sum of all paper stages once and commits one labeled ledger operation", async () => {
  const signal = new AbortController().signal;
  const credits = await withPaperUsage("user", "文献库 · 研究构思", signal, async settle => {
    const meter = getPaperUsage("user")!;
    meter.tokens += 5000;
    await Promise.resolve();
    meter.tokens += 7000;
    expect(getPaperUsage("another-user")).toBeUndefined();
    return Promise.all([settle(), settle()]);
  });
  expect(credits).toEqual([0.6, 0.6]); // round(12000 / 2000)/10 = 0.6
  expect(settleCompletedUsage).toHaveBeenCalledExactlyOnceWith(
    "user", expect.stringMatching(/^paper:/), { tokens: 12000, credits: 0.6 }, signal, "文献库 · 研究构思",
  );
});

it("records no ledger operation when an attempt does not complete", async () => {
  vi.clearAllMocks();
  await withPaperUsage("user", "文献库 · 讨论", new AbortController().signal, async () => {
    getPaperUsage("user")!.tokens += 12000;
  });
  expect(settleCompletedUsage).not.toHaveBeenCalled();
});
