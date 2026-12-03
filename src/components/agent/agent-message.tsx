"use client";

import React, { useState } from "react";
import { useTranslations } from "next-intl";
import { AlertCircle, Brain, ChevronDown, ChevronRight, Copy, Sparkles } from "lucide-react";
import ReactMarkdown from "react-markdown";
import type { UIMessage } from "ai";
import { ToolCallBlock, detectToolFailure } from "./tool-call-block";
import type { ToolInvocationPart } from "./tool-call-block";
import { BreathingBorder, ThinkingParticles } from "@/components/ui/particle-effect";
import {
  remarkPlugins,
  rehypePlugins,
  markdownComponents,
} from "@/lib/markdown/shared-components";
import { getImageFileParts } from "@/lib/ai/message-attachments";
import { ImageAttachmentGrid } from "@/components/ui/image-attachment-grid";
import { toast } from "sonner";
import { conclusionFilesFromToolInputs } from "@/lib/shell/conclusion-files";
import { isEmptyAssistantMessage } from "@/lib/agent/sanitize-agent-messages";
import { readReplyUsage } from "@/lib/billing/reply-usage-types";
import { MessageActionBar } from "@/components/shell/message-action-bar";

/** XML tag used to identify compacted context summary messages. */
const CONTEXT_SUMMARY_TAG_PREFIX = "<context_summary>";

/** Pre-compiled regex for extracting summary content and notice. */
const CONTEXT_SUMMARY_RE = /<context_summary>\n?([\s\S]*?)\n?<\/context_summary>\n?([\s\S]*)/;

/** Check if a user message is a context summary (compacted context). */
function isContextSummaryMessage(text: string): boolean {
  return text.trimStart().startsWith(CONTEXT_SUMMARY_TAG_PREFIX);
}

/** Extract summary content and notice from a context summary message. */
function parseContextSummary(text: string): { summary: string; notice: string } {
  const match = text.match(CONTEXT_SUMMARY_RE);
  if (!match) return { summary: text, notice: "" };
  return { summary: match[1].trim(), notice: match[2].trim() };
}

/** Renders a compacted context summary as a collapsible panel. */
function ContextSummaryBlock({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { summary, notice } = parseContextSummary(text);

  return (
    <div className="animate-slide-in-up">
      <div className="ib-context-summary rounded-xl border border-[#d9ddfb] bg-[#eef0ff] overflow-hidden">
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-[#e6e9ff] transition-colors"
        >
          <Brain className="h-4 w-4 text-[#4f5bd5] shrink-0" />
          <span className="text-xs font-medium text-[#4f5bd5] flex-1">
            {notice || "Context Summary"}
          </span>
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-[#8a91e6]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-[#8a91e6]" />
          )}
        </button>
        {expanded && (
          <div className="px-3 pb-3 border-t border-[#d9ddfb]">
            <div className="mt-2 chat-prose max-w-none text-agent-foreground/80 [&_p]:my-1 [&_h3]:text-[#3b46b8] [&_h3]:text-xs [&_h3]:mt-2 [&_h3]:mb-1 [&_ul]:my-1 [&_li]:my-0 [&_li]:text-xs [&_pre]:bg-agent-card-bg [&_pre]:border [&_pre]:border-agent-border [&_pre]:rounded-lg [&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_code]:text-agent-code [&_code]:break-all dark:prose-invert text-xs leading-relaxed">
              <ReactMarkdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={rehypePlugins}
                components={markdownComponents}
              >{summary}</ReactMarkdown>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function AgentMessageImpl({
  message,
  onOpenFile,
  modelName,
  hideActions,
}: {
  message: UIMessage;
  onOpenFile?: (path: string) => void;
  /** Shown at the end of an answer so the row has context, not just a copy link. */
  modelName?: string;
  /** 回答仍在生成中时隐藏底部操作栏，生成完毕后再显示。 */
  hideActions?: boolean;
}) {
  const t = useTranslations("agent");
  const tShell = useTranslations("shell");
  const isUser = message.role === "user";

  if (isUser) {
    const text =
      message.parts
        ?.filter(
          (p): p is { type: "text"; text: string } => p.type === "text"
        )
        .map((p) => p.text)
        .join("") ?? "";

    // Render context summary messages with special UI
    if (isContextSummaryMessage(text)) {
      return <ContextSummaryBlock text={text} />;
    }

    return (
      <div className="group flex justify-end animate-slide-in-up">
        <div className="ib-askwrap">
          <button
            type="button"
            className="ib-msgcopy"
            aria-label="复制这条提问"
            title="复制"
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => toast.success("已复制"));
            }}
          >
            <Copy className="h-3 w-3" />
          </button>
          <div className="ib-user-bubble min-w-0 max-w-full rounded-[13px] rounded-br-[4px] border border-[#e2e5dd] bg-[#eceee8] px-3.5 py-2.5">
            <div className="space-y-2">
              <ImageAttachmentGrid
                attachments={getImageFileParts(message)}
                imageClassName="h-32 w-32"
                removeLabel={t("removeImage")}
              />
              {text ? (
                <span className="ib-user-text block whitespace-pre-wrap break-words text-[13.5px] leading-[1.65] text-[#1c1e1b]">{text}</span>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Find the last reasoning part index so only it gets the active animation
  const lastReasoningIndex = message.parts
    ? message.parts.reduce((acc, part, idx) => part.type === "reasoning" ? idx : acc, -1)
    : -1;
  const assistantText = (message.parts ?? [])
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
  const conclusionFiles = onOpenFile
    ? conclusionFilesFromToolInputs(
        (message.parts ?? [])
          .filter((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool")
          .map((part) => (part as { input?: unknown }).input),
      )
    : [];

  // 检测本条消息内失败的工具步骤：任意一步失败就在消息顶部主动告知，
  // 避免用户只看文本答复而漏掉折叠区里的红色失败提示。
  const failedTools = (message.parts ?? [])
    .filter((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool")
    .map((part) => {
      const tp = part as unknown as ToolInvocationPart;
      const toolName = tp.toolName ?? (tp.type.startsWith("tool-") ? tp.type.slice(5) : "工具");
      return { ...detectToolFailure(toolName, tp.state, tp.output), toolName, state: tp.state };
    })
    .filter((x) => x.failed);
  const hasFailedTool = failedTools.length > 0;
  if (isEmptyAssistantMessage(message)) return null;

  // Assistant message — render parts
  return (
    <div className="flex gap-2.5 items-start animate-slide-in-up">
      <div className="ib-assistant-avatar mt-[1px] flex h-7 w-7 shrink-0 items-center justify-center rounded-[10px] bg-gradient-to-br from-[#f2f3ff] to-[#e3e6ff] text-[#4f5bd5] shadow-[0_2px_8px_rgba(79,91,213,0.14)]">
        <Sparkles className="h-[17px] w-[17px]" strokeWidth={2.2} />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
      {hasFailedTool && (
        <div className="ib-msg-fail-banner" role="alert">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <div className="min-w-0">
            <div className="ib-msg-fail-title">
              {failedTools.length === 1
                ? "有一步执行失败，本次任务未完成"
                : "多个步骤执行失败，本次任务未完成"}
            </div>
            {failedTools[0]?.reason && (
              <div className="ib-msg-fail-reason">{failedTools[0].reason}</div>
            )}
          </div>
        </div>
      )}
      {message.parts?.map((part, i) => {
        if (part.type === "text") {
          const text = (part as { type: "text"; text: string }).text;
          if (!text.trim()) return null;
          return (
            <div
              key={i}
              className="chat-prose text-sm max-w-none text-agent-foreground [&_p]:my-1.5 [&_pre]:bg-agent-card-bg [&_pre]:border [&_pre]:border-agent-border [&_pre]:rounded-lg [&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_code]:text-agent-code [&_code]:break-all [&_h1]:text-agent-foreground [&_h2]:text-agent-foreground [&_h3]:text-agent-foreground [&_a]:text-agent-accent [&_strong]:text-agent-foreground [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5 dark:prose-invert"
            >
              <ReactMarkdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={rehypePlugins}
                components={markdownComponents}
              >{text}</ReactMarkdown>
            </div>
          );
        }

        // Tool invocation parts — type starts with "tool-"
        if (
          part.type.startsWith("tool-") ||
          part.type === "dynamic-tool"
        ) {
          const previous = message.parts?.[i - 1];
          const startsExecution = !previous || !(previous.type.startsWith("tool-") || previous.type === "dynamic-tool");
          return (
            <React.Fragment key={i}>
              {startsExecution && (
                <div className="ib-execution-label text-[12px] text-[#57574f]">{tShell("execution")}</div>
              )}
              <ToolCallBlock
                part={part as unknown as ToolInvocationPart}
              />
            </React.Fragment>
          );
        }

        // Reasoning part
        if (part.type === "reasoning") {
          const reasoning = (part as { type: "reasoning"; text: string }).text;
          const isLatest = i === lastReasoningIndex;
          return (
            <BreathingBorder key={i} isActive={isLatest}>
              <details className="ib-reasoning text-agent-muted text-xs rounded-lg p-2 relative min-h-[60px]">
                <ThinkingParticles isActive={isLatest} />
                <summary className="cursor-pointer hover:text-agent-accent flex items-center gap-2 relative z-10">
                  <div className="relative flex items-center justify-center">
                    {/* Rotating ring */}
                    <div className="absolute h-5 w-5 animate-spin rounded-full border border-transparent border-t-[#4f5bd5]/60" style={{ animationDuration: '1.5s' }} />
                    {/* Pulsing core */}
                    <span className="inline-block h-2.5 w-2.5 rounded-full bg-gradient-to-r from-[#4f5bd5] to-[#7f8bff] animate-pulse" />
                  </div>
                  <span className="font-medium text-[#4f5bd5]">Thinking...</span>
                  <div className="flex gap-0.5 ml-1">
                    <span className="h-1 w-1 animate-bounce rounded-full bg-[#4f5bd5] [animation-delay:-0.3s]" />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-[#4f5bd5] [animation-delay:-0.15s]" />
                    <span className="h-1 w-1 animate-bounce rounded-full bg-[#4f5bd5]" />
                  </div>
                </summary>
                <pre className="whitespace-pre-wrap mt-2 pl-3 border-l-2 border-[#d9ddfb] text-agent-muted relative z-10">
                  {reasoning}
                </pre>
              </details>
            </BreathingBorder>
          );
        }

        return null;
      })}
      {conclusionFiles.map((file) => (
        <div
          key={file.path}
          role="button"
          tabIndex={0}
          onClick={() => onOpenFile?.(file.path)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onOpenFile?.(file.path);
          }}
          className="ib-reply-file flex w-full max-w-md items-center gap-2 rounded-xl border border-[#ECECEF] bg-[#F7F7F8] px-3 py-2 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[12.5px] font-semibold">{file.name}</span>
            <span className="block truncate text-[10.5px] text-[#9A9AA0]">{file.path}</span>
          </span>
          <button
            type="button"
            className="text-[11px] text-[#57574f]"
            onClick={(event) => {
              event.stopPropagation();
              void navigator.clipboard.writeText(file.name).then(() => toast.success(tShell("copiedName")));
            }}
          >
            {tShell("copyName")}
          </button>
        </div>
      ))}
      {assistantText && !hideActions ? (
        <MessageActionBar
          text={assistantText}
          billingUsage={readReplyUsage(message.metadata)}
          modelName={modelName}
          createdAt={(message as { createdAt?: Date | string }).createdAt}
        />
      ) : null}
      </div>
    </div>
  );
}

/**
 * 流式生成时 useChat 每收到一个 chunk 都会更新 messages 状态，
 * 若不做记忆化，整段历史消息（ReactMarkdown + 工具块）都会被重新解析/渲染，
 * 长对话里会占满主线程，表现为页面假死、点不动其他面板。
 * AI SDK 只会替换正在变化的那条消息，其余消息保持引用不变，因此这里可以安全跳过。
 */
export const AgentMessage = React.memo(AgentMessageImpl);
