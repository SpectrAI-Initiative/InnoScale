import { useState, useEffect } from "react";
import { Copy, Check, ThumbsUp, ThumbsDown, Volume2, VolumeX, Share2, Gem } from "lucide-react";
import { toast } from "sonner";
import { formatReplyUsage, type ReplyUsage } from "@/lib/billing/reply-usage-types";
import type { FeedbackTarget } from "@/lib/reply-feedback";

/**
 * Deep Research 回答底部统一操作栏（从 main 搬运，改造为本地自包含）：
 * 复制 / 赞 / 踩 / 朗读 / 分享，右侧展示算力消耗与时间。
 * - 赞踩：本地 localStorage 持久化（本地无 /api/reply-feedback 后端路由）。
 * - 分享：Web Share API，不支持时回退到剪贴板。
 */
export function MessageActionBar({
  text,
  billingUsage,
  createdAt,
  durationMs,
  feedbackTarget,
}: {
  text: string;
  modelName?: string;
  billingUsage?: ReplyUsage;
  createdAt?: string | Date;
  durationMs?: number;
  feedbackTarget?: FeedbackTarget;
  persistReply?: () => Promise<void>;
}) {
  const usageText = formatReplyUsage(billingUsage);
  const feedbackKey = feedbackTarget
    ? `dr-feedback:${feedbackTarget.source}:${feedbackTarget.workspaceId}:${feedbackTarget.sessionId}:${feedbackTarget.replyId}`
    : null;
  const [vote, setVote] = useState<"up" | "down" | null>(() => {
    if (!feedbackKey || typeof window === "undefined") return null;
    try {
      const stored = window.localStorage.getItem(feedbackKey);
      return stored === "up" || stored === "down" ? stored : null;
    } catch { return null; }
  });
  const [copied, setCopied] = useState(false);
  const [speaking, setSpeaking] = useState(false);

  useEffect(() => () => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
  }, []);

  const copy = async () => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch { /* no-op */ }
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  const toggleVote = (next: "up" | "down") => {
    const value = vote === next ? null : next;
    setVote(value);
    if (feedbackKey) {
      try {
        if (value) window.localStorage.setItem(feedbackKey, value);
        else window.localStorage.removeItem(feedbackKey);
      } catch { /* no-op */ }
    }
    toast.success(value ? "已记录反馈" : "已取消反馈");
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
    if (!text) return;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "zh-CN";
    utterance.onend = () => setSpeaking(false);
    utterance.onerror = () => setSpeaking(false);
    window.speechSynthesis.speak(utterance);
    setSpeaking(true);
  };

  const share = async () => {
    if (!text) return;
    try {
      if (navigator.share) {
        await navigator.share({ title: "InnoScale", text });
      } else {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1600);
      }
    } catch { /* 用户取消分享面板 */ }
  };

  const time = createdAt
    ? new Date(createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })
    : "";

  return (
    <div className="msg-actionbar">
      <button type="button" className="msg-actionbar-btn" title={copied ? "已复制" : "复制"} aria-label="复制" onClick={() => void copy()}>
        {copied ? <Check /> : <Copy />}
      </button>
      <button type="button" className={`msg-actionbar-btn${vote === "up" ? " on" : ""}`}
        title="有帮助" aria-label="有帮助" aria-pressed={vote === "up"} onClick={() => toggleVote("up")}><ThumbsUp /></button>
      <button type="button" className={`msg-actionbar-btn${vote === "down" ? " on" : ""}`}
        title="没帮助" aria-label="没帮助" aria-pressed={vote === "down"} onClick={() => toggleVote("down")}><ThumbsDown /></button>
      <button type="button" className={`msg-actionbar-btn${speaking ? " on" : ""}`}
        title={speaking ? "停止朗读" : "朗读"} aria-label="朗读" onClick={speak}>
        {speaking ? <VolumeX /> : <Volume2 />}
      </button>
      <button type="button" className="msg-actionbar-btn" title="分享" aria-label="分享" onClick={() => void share()}><Share2 /></button>

      <span className="msg-actionbar-sp" />
      {usageText && <span className="msg-actionbar-meta"><Gem /> {usageText}</span>}
      {typeof durationMs === "number" ? (
        <span className="msg-actionbar-meta">{durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`}</span>
      ) : null}
      {time ? <span className="msg-actionbar-meta">{time}</span> : null}
    </div>
  );
}
