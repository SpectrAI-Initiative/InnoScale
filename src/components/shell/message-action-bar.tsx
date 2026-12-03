"use client";

import { useState } from "react";
import { Copy, ThumbsUp, ThumbsDown, Volume2, Share2, Gem, Sparkles } from "lucide-react";
import { toast } from "sonner";

/**
 * 助手回答底部统一操作栏：复制 / 赞 / 踩 / 朗读 / 转发 / 更多，
 * 右侧展示 token 消耗、模型名与时间。没有真实 token 统计时显示「--」，不编造数字。
 */
export function MessageActionBar({
  text,
  modelName,
  tokenCost,
  billingUsage,
  createdAt,
  durationMs,
}: {
  text: string;
  modelName?: string;
  billingUsage?: import("@/lib/billing/reply-usage-types").ReplyUsage;
  tokenCost?: string | number;
  createdAt?: string | Date;
  durationMs?: number;
}) {
  const [vote, setVote] = useState<"up" | "down" | null>(null);
  const [speaking, setSpeaking] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(text).then(() => toast.success("已复制"));
  };

  const speak = () => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      toast.error("当前浏览器不支持朗读");
      return;
    }
    if (speaking) {
      window.speechSynthesis.cancel();
      setSpeaking(false);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "zh-CN";
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utterance);
    setSpeaking(true);
  };

  const share = async () => {
    try {
      if (navigator.share) {
        await navigator.share({ title: "InnoScale 回答", text });
        return;
      }
      await navigator.clipboard.writeText(text);
      toast.success("已复制，可粘贴转发");
    } catch {
      // 用户取消分享时保持静默
    }
  };

  const time = createdAt
    ? new Date(createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : "";

  return (
    <div className="msg-actionbar">
      <button type="button" className="msg-actionbar-btn" title="复制" aria-label="复制" onClick={copy}><Copy /></button>
      <button
        type="button"
        className={`msg-actionbar-btn${vote === "up" ? " on" : ""}`}
        title="有帮助"
        aria-label="有帮助"
        onClick={() => { setVote((v) => (v === "up" ? null : "up")); toast.success("感谢反馈"); }}
      ><ThumbsUp /></button>
      <button
        type="button"
        className={`msg-actionbar-btn${vote === "down" ? " on" : ""}`}
        title="没帮助"
        aria-label="没帮助"
        onClick={() => { setVote((v) => (v === "down" ? null : "down")); toast.success("感谢反馈"); }}
      ><ThumbsDown /></button>
      <button type="button" className={`msg-actionbar-btn${speaking ? " on" : ""}`} title={speaking ? "停止朗读" : "朗读"} aria-label="朗读" onClick={speak}><Volume2 /></button>
      <button type="button" className="msg-actionbar-btn" title="转发" aria-label="转发" onClick={() => void share()}><Share2 /></button>

      <span className="msg-actionbar-sp" />
      <span className="msg-actionbar-meta" title={billingUsage?.status === "pending" ? "部分模型调用尚未结算" : !billingUsage && tokenCost === undefined ? "暂无已结算用量" : undefined}>
        共消耗 <Gem /> {billingUsage?.status === "settled"
          ? `${billingUsage.tokens.toLocaleString()} Token · ${billingUsage.credits.toLocaleString()} Credit`
          : billingUsage?.status === "pending" ? "结算待确认" : tokenCost ?? "--"}
      </span>
      {modelName ? <span className="msg-actionbar-meta"><Sparkles /> {modelName}</span> : null}
      {typeof durationMs === "number" ? (
        <span className="msg-actionbar-meta">{durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`}</span>
      ) : null}
      {time ? <span className="msg-actionbar-meta">{time}</span> : null}
    </div>
  );
}
