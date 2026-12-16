import { describe, expect, it } from "vitest";
import { isNewestFirst, mergeApiMessages, toDisplayOrder } from "./message-order";

describe("toDisplayOrder", () => {
  it("reverses a newest-first list once and keeps U/A alternation", () => {
    const newestFirst = [
      { id: "a-hao", role: "assistant" as const, time: 400 },
      { id: "u-402", role: "user" as const, time: 300 },
      { id: "a-yan", role: "assistant" as const, time: 200 },
      { id: "u-yan", role: "user" as const, time: 100 },
    ];
    expect(isNewestFirst(newestFirst)).toBe(true);
    expect(toDisplayOrder(newestFirst).map((m) => m.id)).toEqual([
      "u-yan",
      "a-yan",
      "u-402",
      "a-hao",
    ]);
  });

  it("leaves an already-chronological (order=asc) list alone", () => {
    const asc = [
      { id: "u-yan", role: "user" as const, time: 100 },
      { id: "a-yan", role: "assistant" as const, time: 200 },
      { id: "u-402", role: "user" as const, time: 300 },
      { id: "a-hao", role: "assistant" as const, time: 400 },
    ];
    expect(isNewestFirst(asc)).toBe(false);
    expect(toDisplayOrder(asc).map((m) => m.id)).toEqual([
      "u-yan",
      "a-yan",
      "u-402",
      "a-hao",
    ]);
  });

  it("detects newest-first from role endpoints when timestamps are missing", () => {
    const newestFirst = [
      { id: "a2", role: "assistant" as const, time: 0 },
      { id: "u2", role: "user" as const, time: 0 },
      { id: "a1", role: "assistant" as const, time: 0 },
      { id: "u1", role: "user" as const, time: 0 },
    ];
    expect(isNewestFirst(newestFirst)).toBe(true);
    expect(toDisplayOrder(newestFirst).map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });

  it("does not invent a role shuffle that collapses turns into U,U,A,A", () => {
    const ascNoTimes = [
      { id: "u1", role: "user" as const, time: 0 },
      { id: "a1", role: "assistant" as const, time: 0 },
      { id: "u2", role: "user" as const, time: 0 },
      { id: "a2", role: "assistant" as const, time: 0 },
    ];
    expect(isNewestFirst(ascNoTimes)).toBe(false);
    expect(toDisplayOrder(ascNoTimes).map((m) => m.id)).toEqual(["u1", "a1", "u2", "a2"]);
  });
});

describe("mergeApiMessages", () => {
  it("keeps COS-seeded history when the live Gateway only returns the new turn", () => {
    const seeded = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
      { id: "u2", role: "user" as const, time: 3 },
      { id: "a2", role: "assistant" as const, time: 4 },
    ];
    const liveOnly = [
      { id: "u3", role: "user" as const, time: 5 },
      { id: "a3", role: "assistant" as const, time: 6 },
    ];
    expect(mergeApiMessages(seeded, liveOnly).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
      "u3",
      "a3",
    ]);
  });

  it("replaces with the API list when it already covers every prior id", () => {
    const previous = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
    ];
    const full = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
      { id: "u2", role: "user" as const, time: 3 },
      { id: "a2", role: "assistant" as const, time: 4 },
    ];
    expect(mergeApiMessages(previous, full).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
  });

  it("keeps history when a same-length live window has different ids", () => {
    // Equal length must not mean "replace": seeded u1/a1 vs live-only u2/a2.
    const seeded = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
    ];
    const liveOnly = [
      { id: "u2", role: "user" as const, time: 3 },
      { id: "a2", role: "assistant" as const, time: 4 },
    ];
    expect(mergeApiMessages(seeded, liveOnly).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
  });

  it("does not drop history when the previous list still holds a local placeholder", () => {
    const previous = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
      { id: "local-9", role: "user" as const, time: 9 },
    ];
    const liveOnly = [{ id: "u2", role: "user" as const, time: 3 }];
    expect(mergeApiMessages(previous, liveOnly).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
    ]);
  });

  it("keeps 12-turn (24-message) U/A alternation chronological across order=asc and newest-first feeds (U26)", () => {
    const asc = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      return [
        { id: `u-${n}`, role: "user" as const, time: n * 2 - 1 },
        { id: `a-${n}`, role: "assistant" as const, time: n * 2 },
      ];
    }).flat();

    expect(isNewestFirst(asc)).toBe(false);
    expect(toDisplayOrder(asc).map((m) => m.id)).toEqual(asc.map((m) => m.id));

    const reversed = [...asc].reverse();
    expect(isNewestFirst(reversed)).toBe(true);
    expect(toDisplayOrder(reversed).map((m) => m.id)).toEqual(asc.map((m) => m.id));
  });

  it("retires multiple local-* placeholders once live API turns arrive (U28)", () => {
    const previous = [
      { id: "u1", role: "user" as const, time: 1 },
      { id: "a1", role: "assistant" as const, time: 2 },
      { id: "local-100", role: "user" as const, time: 100 },
      { id: "local-101", role: "assistant" as const, time: 101 },
    ];
    const liveOnly = [
      { id: "u2", role: "user" as const, time: 10 },
      { id: "a2", role: "assistant" as const, time: 11 },
    ];
    expect(mergeApiMessages(previous, liveOnly).map((m) => m.id)).toEqual([
      "u1",
      "a1",
      "u2",
      "a2",
    ]);
  });
});
