"use client";

import { formatReplyUsage } from "@/lib/billing/reply-usage-types";

import { useState } from "react";
import { Copy, ThumbsUp, ThumbsDown, Volume2, Gem, Sparkles } from "lucide-react";
import { toast } from "sonner";
import { REPLY_FEEDBACK_REASONS, type FeedbackReason, type FeedbackTarget } from "@/lib/reply-feedback";
import { ReplyShareDialog } from "./reply-share-dialog";
import { useReplyFeedback } from "./use-reply-feedback";

/**
 * 助手回答底部统一操作栏：复制 / 赞 / 踩 / 朗读 / 转发 / 更多，
 * 右侧展示 Credit 消耗、模型名与时间。
 */
export function MessageActionBar({
  text,
  modelName,
  billingUsage,
  createdAt,
  durationMs,
  feedbackTarget,
  persistReply,
}: {
  text: string;
  modelName?: string;
  billingUsage?: import("@/lib/billing/reply-usage-types").ReplyUsage;
  createdAt?: string | Date;
  durationMs?: number;
  feedbackTarget?: FeedbackTarget;
  persistReply?: () => Promise<void>;
}) {
  const usageText = formatReplyUsage(billingUsage);
  const feedback = useReplyFeedback(feedbackTarget, persistReply);
  const vote = feedback.current?.vote;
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

  const time = createdAt
    ? new Date(createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : "";

  return (
    <div className="msg-actionbar">
      <button type="button" className="msg-actionbar-btn" title="复制" aria-label="复制" onClick={copy}><Copy /></button>
      {feedback.enabled && (
        <>
          <button type="button" className={`msg-actionbar-btn${vote === "up" ? " on" : ""}`}
            title="有帮助" aria-label="有帮助" aria-pressed={vote === "up"} disabled={feedback.saving || feedback.loading}
            onClick={() => void feedback.save(vote === "up" ? null : "up")}><ThumbsUp /></button>
          <button type="button" className={`msg-actionbar-btn${vote === "down" ? " on" : ""}`}
            title="没帮助" aria-label="没帮助" aria-pressed={vote === "down"} disabled={feedback.saving || feedback.loading}
            onClick={() => void feedback.save(vote === "down" ? null : "down")}><ThumbsDown /></button>
          {vote === "down" && (
            <select className="max-w-28 rounded border bg-background px-1 text-xs text-foreground"
              aria-label="点踩原因（选填）" value={feedback.current?.reason ?? ""} disabled={feedback.saving}
              onChange={event => void feedback.save("down", (event.target.value || null) as FeedbackReason | null)}>
              <option value="">选填原因</option>
              {Object.entries(REPLY_FEEDBACK_REASONS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          )}
        </>
      )}
      <button type="button" className={`msg-actionbar-btn${speaking ? " on" : ""}`} title={speaking ? "停止朗读" : "朗读"} aria-label="朗读" onClick={speak}><Volume2 /></button>
      <ReplyShareDialog text={text} />

      <span className="msg-actionbar-sp" />
      {usageText && <span className="msg-actionbar-meta"><Gem /> {usageText}</span>}
      {modelName ? <span className="msg-actionbar-meta"><Sparkles /> {modelName}</span> : null}
      {typeof durationMs === "number" ? (
        <span className="msg-actionbar-meta">{durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`}</span>
      ) : null}
      {time ? <span className="msg-actionbar-meta">{time}</span> : null}
    </div>
  );
}
