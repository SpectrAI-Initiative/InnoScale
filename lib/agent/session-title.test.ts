import { describe, expect, it } from "vitest";
import {
  deriveAgentSessionTitle,
  deriveSessionTitle,
  isDefaultSessionName,
  isDefaultResearchName,
  nextResearchName,
} from "./session-title";

describe("deriveSessionTitle", () => {
  it("去请求前缀并取第一个分句", () => {
    expect(deriveSessionTitle("帮我分析一下时间序列 Transformer 的架构，顺便对比 CNN。")).toMatch(/^时间序列/);
  });

  it("Agent 保留完整分句，用于顶栏和已有会话标题还原", () => {
    expect(deriveAgentSessionTitle("Retrive smiles of aspirin and compute its QED score"))
      .toBe("Retrive smiles of aspirin and compute its QED score");
  });

  it("保留短问题原文", () => {
    expect(deriveSessionTitle("锂离子电池衰减机制"))
      .toBe("锂离子电池衰减机制");
  });

  it("长标题截断并只在默认名时允许覆盖", () => {
    expect(deriveSessionTitle("请调研大模型记忆机制在科研自动化的应用与局限")).toContain("…");
    expect(isDefaultSessionName("任务1")).toBe(true);
    expect(isDefaultSessionName("新对话")).toBe(true);
    expect(isDefaultSessionName("新对话2")).toBe(true);
    expect(isDefaultSessionName("我的研究")).toBe(false);
  });
});

describe("research default naming", () => {
  it("从已有研究名推导下一个新研究N", () => {
    expect(nextResearchName(["新研究", "新研究1", "我的课题"])).toBe("新研究2");
    expect(nextResearchName([])).toBe("新研究");
  });

  it("只有默认名允许被首条输入覆盖", () => {
    expect(isDefaultResearchName("新研究")).toBe(true);
    expect(isDefaultResearchName("研究1")).toBe(true);
    expect(isDefaultResearchName("时间序列综述")).toBe(false);
  });
});
