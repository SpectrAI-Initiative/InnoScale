import { describe, expect, it } from "vitest";
import { deriveSessionTitle, isDefaultSessionName } from "./session-title";

describe("isDefaultSessionName (U29/U39 auto-title guard)", () => {
  it("treats only the generated default names as replaceable", () => {
    expect(isDefaultSessionName("新对话")).toBe(true);
    expect(isDefaultSessionName("新对话3")).toBe(true);
    expect(isDefaultSessionName(" 新对话12 ")).toBe(true);
    expect(isDefaultSessionName("任务4")).toBe(true);
  });

  it("never lets the first prompt overwrite a name the user chose (U39)", () => {
    expect(isDefaultSessionName("U39-我的命名")).toBe(false);
    expect(isDefaultSessionName("新对话-钙钛矿")).toBe(false);
    expect(isDefaultSessionName("Agent 1")).toBe(false);
    expect(isDefaultSessionName("")).toBe(false);
    expect(isDefaultSessionName(undefined)).toBe(false);
  });
});

describe("deriveSessionTitle", () => {
  it("strips request prefixes and keeps the first clause", () => {
    expect(deriveSessionTitle("帮我分析一下钙钛矿电池的湿热稳定性，并给出方案")).toBe("钙钛矿电池的湿热稳定性");
  });

  it("caps the length and falls back for empty input", () => {
    expect(deriveSessionTitle("一二三四五六七八九十一二三四五六")).toBe("一二三四五六七八九十一二三四…");
    expect(deriveSessionTitle("   ")).toBe("新任务");
  });
});
