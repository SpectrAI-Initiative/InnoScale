"use client";

import React, { useState } from "react";
import { useTranslations } from "next-intl";
import { Brain, ChevronDown, ChevronRight, Copy, Sparkles } from "lucide-react";
import ReactMarkdown from "react-markdown";
import type { UIMessage } from "ai";
import { ToolCallBlock } from "./tool-call-block";
import type { ToolInvocationPart } from "./tool-call-block";
import {
  remarkPlugins,
  rehypePlugins,
  markdownComponents,
} from "@/lib/markdown/shared-components";
import { WorkspaceAttachmentList } from "./workspace-attachment-list";
import { readWorkspaceAttachments } from "@/lib/agent/workspace-attachments";
import { getImageFileParts } from "@/lib/ai/message-attachments";
import { ImageAttachmentGrid } from "@/components/ui/image-attachment-grid";
import { toast } from "sonner";
import { conclusionFilesFromToolParts } from "@/lib/shell/conclusion-files";
import { isEmptyAssistantMessage } from "@/lib/agent/sanitize-agent-messages";
import { formatReplyUsage, type ReplyUsage } from "@/lib/billing/reply-usage-types";
import type { FeedbackTarget } from "@/lib/reply-feedback";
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
  workspacePath,
  modelName,
  hideActions,
  billingUsage,
  feedbackScope,
  persistReply,
}: {
  message: UIMessage;
  onOpenFile?: (path: string) => void;
  workspacePath?: string;
  /** Shown at the end of an answer so the row has context, not just a copy link. */
  modelName?: string;
  /** 回答仍在生成中时隐藏底部操作栏，生成完毕后再显示。 */
  hideActions?: boolean;
  billingUsage?: ReplyUsage;
  feedbackScope?: Omit<FeedbackTarget, "replyId">;
  persistReply?: () => Promise<void>;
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

    const attachments = readWorkspaceAttachments(message.metadata);

    // Render context summary messages with special UI
    if (isContextSummaryMessage(text)) {
      return <ContextSummaryBlock text={text} />;
    }

    return (
      <div className="group flex justify-end animate-slide-in-up">
        <div className="ib-askwrap">
          {!!text && <button
            type="button"
            className="ib-msgcopy"
            aria-label="复制这条提问"
            title="复制"
            onClick={() => {
              void navigator.clipboard.writeText(text).then(() => toast.success("已复制"));
            }}
          >
            <Copy className="h-3 w-3" />
          </button>}
          <div className="ib-user-bubble min-w-0 max-w-full rounded-[13px] rounded-br-[4px] border border-[#e2e5dd] bg-[#eceee8] px-3.5 py-2.5">
            <div className="space-y-2">
              {workspacePath && <WorkspaceAttachmentList paths={attachments} workspacePath={workspacePath} onOpenFile={onOpenFile} />}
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

  const isTool = (part: UIMessage["parts"][number]) =>
    part.type.startsWith("tool-") || part.type === "dynamic-tool";
  const isExecution = (part: UIMessage["parts"][number]) =>
    isTool(part) || part.type === "reasoning" || part.type === "step-start";
  const parts = message.parts ?? [];
  const assistantText = (message.parts ?? [])
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n\n")
    .trim();
  const conclusionFiles = onOpenFile
    ? conclusionFilesFromToolParts(
        (message.parts ?? [])
          .filter((part) => part.type.startsWith("tool-") || part.type === "dynamic-tool"),
      )
    : [];

  const usageText = formatReplyUsage(billingUsage);
  if (isEmptyAssistantMessage(message)) return null;

  // Assistant message — render parts
  return (
    <div className="flex gap-2.5 items-start animate-slide-in-up">
      <div className="ib-assistant-avatar mt-[1px] flex h-7 w-7 shrink-0 items-center justify-center rounded-[10px] bg-gradient-to-br from-[#f2f3ff] to-[#e3e6ff] text-[#4f5bd5] shadow-[0_2px_8px_rgba(79,91,213,0.14)]">
        <Sparkles className="h-[17px] w-[17px]" strokeWidth={2.2} />
      </div>
      <div className="min-w-0 flex-1 space-y-2">
      {message.parts?.map((part, i) => {
        if (part.type === "text") {
          const text = (part as { type: "text"; text: string }).text;
          if (!text.trim()) return null;
          return (
            <div
              key={i}
              className="chat-prose agent-answer-prose text-sm max-w-none text-agent-foreground [&_p]:my-1.5 [&_pre]:bg-agent-card-bg [&_pre]:border [&_pre]:border-agent-border [&_pre]:rounded-lg [&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_code]:text-agent-code [&_code]:break-all [&_h1]:text-agent-foreground [&_h2]:text-agent-foreground [&_h3]:text-agent-foreground [&_a]:text-agent-accent [&_strong]:text-agent-foreground [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5 dark:prose-invert"
            >
              <ReactMarkdown
                remarkPlugins={remarkPlugins}
                rehypePlugins={rehypePlugins}
                components={markdownComponents}
              >{text}</ReactMarkdown>
            </div>
          );
        }

        if (isExecution(part)) {
          if (i > 0 && isExecution(parts[i - 1])) return null;
          let end = i + 1;
          while (end < parts.length && isExecution(parts[end])) end++;
          const steps = parts.slice(i, end);
          const toolCount = steps.filter(isTool).length;
          if (!steps.some(step => step.type !== "step-start")) return null;

          return (
            <details key={i} className="group/run my-2 min-w-0 text-[11px] text-muted-foreground">
              <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded px-1 py-1 font-medium focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-3.5 transition-transform group-open/run:rotate-90" aria-hidden="true" />
                {toolCount ? `执行记录 · ${toolCount} 次工具调用` : "思考记录"}
              </summary>
              <div className="ml-2.5 min-w-0 border-l border-border pl-2">
                {steps.map((step, index) => {
                  if (isTool(step)) return <ToolCallBlock key={index} part={step as unknown as ToolInvocationPart} />;
                  if (step.type !== "reasoning" || !step.text.trim()) return null;
                  return <details key={index} className="px-2 py-1">
                    <summary className="cursor-pointer truncate">
                      {step.state === "streaming" ? "思考中" : "已思考"} · {step.text.replace(/\s+/g, " ").trim()}
                    </summary>
                    <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words py-1">{step.text}</div>
                  </details>;
                })}
              </div>
            </details>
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
          billingUsage={billingUsage}
          feedbackTarget={feedbackScope ? { ...feedbackScope, replyId: message.id } : undefined}
          persistReply={persistReply}
          modelName={modelName}
          createdAt={(message as { createdAt?: Date | string }).createdAt}
        />
      ) : !hideActions && usageText ? (
        <p className="px-1 text-right text-xs text-muted-foreground" role="status">{usageText}</p>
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
