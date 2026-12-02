"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";

const STYLE_STORAGE_KEY = "innoscale-conversation-style";

const STYLE_PRESETS = [
  {
    id: "conclusion",
    name: "结论先行",
    text: "先给出明确结论，再用不超过三条依据支撑；不要复述我的问题，不要铺垫。",
  },
  {
    id: "reviewer",
    name: "审稿人视角",
    text: "以严谨审稿人的视角审视我的假设，先指出漏洞与反例，再给出可执行的改进建议。",
  },
  {
    id: "reasoning",
    name: "逐步推导",
    text: "展示关键推理步骤与中间假设，每一步说明依据，最后给出明确结论。",
  },
  {
    id: "concise",
    name: "严谨简洁",
    text: "回答控制在 300 字以内，只陈述有依据的判断，不确定的地方明确标注。",
  },
];

function readConversationStyle(): {
  text: string;
  preset: string | null;
} {
  if (typeof window === "undefined") {
    return { text: "", preset: null };
  }
  try {
    const value = window.localStorage.getItem(STYLE_STORAGE_KEY) || "";
    const match = value
      ? STYLE_PRESETS.find((preset) => preset.text === value)
      : undefined;
    return { text: value, preset: match?.id ?? null };
  } catch {
    return { text: "", preset: null };
  }
}

export function ConversationStyleSettings() {
  const [initial] = useState(readConversationStyle);
  const [text, setText] = useState(initial.text);
  const [saved, setSaved] = useState(initial.text);
  const [activePreset, setActivePreset] = useState<string | null>(initial.preset);

  const save = () => {
    const value = text.trim();
    try {
      if (value) window.localStorage.setItem(STYLE_STORAGE_KEY, value);
      else window.localStorage.removeItem(STYLE_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
    setSaved(value);
    window.dispatchEvent(
      new CustomEvent("innoscale:style-change", { detail: { value } }),
    );
    toast.success(value ? "对话风格已保存并应用" : "已恢复默认对话风格");
  };

  const applyPreset = (preset: (typeof STYLE_PRESETS)[number]) => {
    setText(preset.text);
    setActivePreset(preset.id);
  };

  return (
    <section id="st-panel-style" className="st-on">
      <div className="st-phead">
        <h1 className="st-ptitle">对话风格</h1>
        <p className="st-psub">定义 Innoscale 的回复方式，保存后对新对话生效</p>
      </div>

      <div className="cs-grid">
        <div className="cs-panel">
          <h3>快速预设</h3>
          <p className="cs-desc">选择一个起点，仍可继续编辑右侧内容</p>
          <div className="cs-presets">
            {STYLE_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className={`cs-preset${activePreset === preset.id ? " on" : ""}`}
                onClick={() => applyPreset(preset)}
              >
                <span>{preset.name}</span>
                {activePreset === preset.id ? <Check size={14} /> : null}
              </button>
            ))}
          </div>
          <p className="cs-tip">风格要求会作为系统指令注入每一条新对话。</p>
        </div>

        <div className="cs-panel">
          <div className="cs-labelrow">
            <h3>风格要求</h3>
            <span className="cs-count">{text.length}/500</span>
          </div>
          <textarea
            className="cs-textarea"
            value={text}
            maxLength={500}
            placeholder="例如：回答先给结论，再列出三条依据；不确定处明确说明，不要编造文献。"
            onChange={(event) => {
              setText(event.target.value);
              setActivePreset(null);
            }}
          />
          <div className="cs-actions">
            <button type="button" className="cs-primary" onClick={save}>
              保存并应用
            </button>
            <button
              type="button"
              className="cs-ghost"
              onClick={() => {
                setText("");
                setActivePreset(null);
              }}
            >
              清空
            </button>
            {saved ? <span className="cs-live">已生效</span> : null}
          </div>
          <p className="cs-tip">仅影响保存后发起的新对话，历史消息不会被改写。</p>
        </div>
      </div>
    </section>
  );
}

export { SubscriptionSettings, UsageSettings } from "./billing-settings";
