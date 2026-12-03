"use client";

import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { toast } from "sonner";
import { SUPPORT_EMAIL } from "./settings-nav";
import { useStorageScope } from "@/lib/hooks/use-storage-scope";
import {
  readStyle,
  styleStorageKey,
  writeStyle,
  STYLE_CHANGE_EVENT,
} from "@/lib/conversation-style-store";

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

function presetFor(value: string): string | null {
  return STYLE_PRESETS.find((preset) => preset.text === value)?.id ?? null;
}

export function ConversationStyleSettings() {
  const { scope } = useStorageScope();
  const storageKey = styleStorageKey(scope);
  // 账号切换或外部变更时，重新读取当前账号保存的对话风格。
  const [text, setText] = useState(() => readStyle(storageKey));
  const [saved, setSaved] = useState(() => readStyle(storageKey));
  const [activePreset, setActivePreset] = useState<string | null>(() =>
    presetFor(readStyle(storageKey))
  );
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const value = readStyle(storageKey);
      setText(value);
      setSaved(value);
      setActivePreset(presetFor(value));
    });
    const onChange = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; value?: string }>).detail;
      if (detail?.key && detail.key !== storageKey) return;
      const v = detail?.value ?? "";
      setText(v);
      setSaved(v);
      setActivePreset(presetFor(v));
    };
    window.addEventListener(STYLE_CHANGE_EVENT, onChange);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener(STYLE_CHANGE_EVENT, onChange);
    };
  }, [storageKey]);

  const save = () => {
    const value = text.trim();
    writeStyle(storageKey, value);
    setSaved(value);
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

/* ── 计费：订阅与用量 ──────────────────────────────────────────────
 * 数据模型与接口文档保持一致：
 *   /api/billing/subscription  → 套餐、额度规则、AccessKey
 *   /api/billing/usage         → 余额、构成、趋势、流水
 * 后端未接入前使用同结构示例数据，字段语义已按真实账本设计。
 */
