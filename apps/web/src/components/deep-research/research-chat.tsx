"use client";

import { useState, useRef, useEffect, memo } from "react";
import { extractPendingQuestions, messageNeedsUserAnswer } from "@/lib/deep-research/awaiting-answer";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Send, Brain, User, CheckCircle, XCircle, Loader2, FileText, PlayCircle, Square, RotateCcw } from "lucide-react";
import { CheckpointReview } from "./checkpoint-review";
import { ArtifactViewer } from "./artifact-viewer";
import { isNodeDetailOnlyMessage } from "@/lib/deep-research/node-transcript";
import {
  isActiveSessionStatus,
  isAwaitingConfirmationSessionStatus,
  isCompletedSessionStatus,
  isTerminalSessionStatus,
} from "@/lib/deep-research/session-status";
import { getNodeDisplayLabel, getStructuredRoleDisplayName, RESEARCHER_ROLE_ID } from "@/lib/deep-research/role-registry";
import {
  getLatestFinalReportArtifact,
  resolveFinalReportPresentation,
} from "@/lib/deep-research/final-report";
import { CreditLimitNotice } from "@/components/shell/credit-limit-notice";
import { scopeKey, useStorageScope } from "@/lib/hooks/use-storage-scope";
import { formatReplyUsage, readReplyUsage } from "@/lib/billing/reply-usage-types";
import { MessageActionBar } from "@/components/shell/message-action-bar";
import type {
  DeepResearchMessage,
  DeepResearchSession,
  DeepResearchNode,
  DeepResearchArtifact,
  ConfirmationOutcome,
  CheckpointPackage,
} from "@/lib/deep-research/types";

// 仅用于界面展示的英文标签 -> 中文映射，不改变后端枚举值本身。
const UI_LABEL_ZH: Record<string, string> = {
  // 会话/节点状态
  pending: "待处理",
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  skipped: "已跳过",
  awaiting_approval: "等待批准",
  awaiting_user_confirmation: "等待确认",
  awaiting_confirmation: "等待确认",
  superseded: "已被取代",
  cancelled: "已取消",
  stopped_by_user: "已由用户停止",
  // 会话状态
  intake: "待完善",
  planning: "规划中",
  planning_in_progress: "规划中",
  literature_in_progress: "文献检索中",
  literature_blocked: "文献检索受阻",
  awaiting_additional_literature: "待补充文献",
  awaiting_resource: "等待资源",
  validation_planning_in_progress: "验证规划中",
  execution_prepared: "待执行",
  execution_in_progress: "执行中",
  reviewing: "复核中",
  final_report_generated: "报告已生成",
  // 角色名称
  Researcher: "研究员",
  "Main Brain": "研究员",
  Reviewer: "结果与证据分析师",
  Synthesizer: "结果与证据分析师",
  "Literature Intelligence Analyst": "文献情报分析师",
  "Experiment Architecture Designer": "实验架构设计师",
  "Research Software Engineer": "研究软件工程师",
  "Experiment Operations Engineer": "实验运维工程师",
  "Results and Evidence Analyst": "结果与证据分析师",
  "Research Asset Reuse Specialist": "研究资产复用专家",
  // 产物类型
  research_brief: "研究简报",
  evidence_card: "证据卡片",
  structured_summary: "结构化摘要",
  literature_round_summary: "文献轮次摘要",
  reviewer_packet: "审核数据包",
  review_assessment: "审核评估",
  main_brain_audit: "研究员审计",
  provisional_conclusion: "临时结论",
  validation_plan: "验证计划",
  execution_manifest: "执行清单",
  execution_plan: "执行计划",
  step_result: "步骤结果",
  experiment_result: "实验结果",
  memory_profile: "记忆档案",
  memory_snapshot: "记忆快照",
  memory_index: "记忆索引",
  final_report: "最终报告",
  task_graph: "任务图",
  checkpoint: "检查点",
  task_board: "任务看板",
  collaboration_packet: "协作数据包",
  role_specification: "角色规格",
  protocol_graph: "协议图",
  json: "JSON 数据",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

interface ResearchChatProps {
  session: DeepResearchSession;
  messages: DeepResearchMessage[];
  nodes: DeepResearchNode[];
  artifacts: DeepResearchArtifact[];
  onSendMessage: (content: string, onCreditLimit: () => void) => Promise<boolean>;
  onApprove: (nodeId: string, approved: boolean, feedback?: string) => Promise<void>;
  onConfirm: (nodeId: string, outcome: ConfirmationOutcome, feedback?: string) => Promise<void>;
}

export const ResearchChat = memo(function ResearchChat({
  session,
  messages,
  nodes,
  artifacts,
  onSendMessage,
  onApprove,
  onConfirm,
}: ResearchChatProps) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [pending, setPending] = useState<{ key: string; content: string } | null>(null);
  const { scope, ready } = useStorageScope();
  const pendingKey = ready && scope ? scopeKey(scope, `research-credit-retry:${session.id}`) : null;
  const pendingContent = pending && pending.key === pendingKey ? pending.content : null;
  useEffect(() => {
    if (!pendingKey) return;
    try {
      const content = localStorage.getItem(pendingKey);
      if (content) setPending({ key: pendingKey, content });
    } catch { /* Storage may be disabled. */ }
  }, [pendingKey]);
  const updatePending = (content: string | null) => {
    if (!pendingKey) return;
    setPending(content ? { key: pendingKey, content } : null);
    try {
      if (content) localStorage.setItem(pendingKey, content);
      else localStorage.removeItem(pendingKey);
    } catch { /* The visible conversation still retains the message. */ }
  };
  const scrollRef = useRef<HTMLDivElement>(null);

  const awaitingApprovalNodes = nodes.filter((n) => n.status === "awaiting_approval");
  const completedStepCount = nodes.filter((n) => n.status === "completed").length;
  const isRunning = isActiveSessionStatus(session.status);
  const isAwaitingConfirmation = isAwaitingConfirmationSessionStatus(session.status);
  const isCompleted = isCompletedSessionStatus(session.status);
  const isFailed = session.status === "failed";
  const isCancelled = session.status === "cancelled";
  const isStopped = session.status === "stopped_by_user";
  const isTerminal = isTerminalSessionStatus(session.status);
  const assistantLabel = zhLabel(getStructuredRoleDisplayName(RESEARCHER_ROLE_ID));

  // Get the pending checkpoint data
  const pendingCheckpoint = isAwaitingConfirmation && session.pendingCheckpointId
    ? artifacts.find((a) => a.id === session.pendingCheckpointId)
    : null;
  const pendingCheckpointData = pendingCheckpoint?.content as CheckpointPackage | undefined;

  // Get the final report artifact (for completed sessions)
  const finalReportArtifact = getLatestFinalReportArtifact(artifacts);
  const reportUsage = formatReplyUsage(readReplyUsage(finalReportArtifact?.provenance));
  const { citationCoverage: finalReportCitationCoverage } = resolveFinalReportPresentation(finalReportArtifact, artifacts);
  const visibleMessages = messages.filter((message) => !isNodeDetailOnlyMessage(message));

  const lastMessage = visibleMessages.at(-1);
  const questions = isRunning && !isAwaitingConfirmation && lastMessage &&
    lastMessage.role === "main_brain" && messageNeedsUserAnswer(lastMessage.content)
    ? extractPendingQuestions(lastMessage.content) : [];
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottom = useRef(true);

  useEffect(() => {
    const viewport = scrollRef.current?.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]');
    if (!viewport) return;
    viewportRef.current = viewport;
    const onScroll = () => {
      pinnedToBottom.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48;
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport && pinnedToBottom.current) viewport.scrollTop = viewport.scrollHeight;
  }, [visibleMessages.length, lastMessage?.content, pendingContent, isAwaitingConfirmation, isCompleted]);

  const handleSend = async (retry = false) => {
    const content = retry ? pendingContent : input.trim();
    if (!content || sending || !pendingKey || (!retry && pendingContent)) return;
    setSending(true);
    const submitted = input;
    let blocked = false;
    try {
      const saved = await onSendMessage(content, () => {
        blocked = true;
        updatePending(content);
      });
      if (saved && retry) updatePending(null);
      if ((saved || blocked) && !retry) {
        setInput(current => current === submitted ? "" : current);
      }
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleCheckpointConfirm = async (outcome: ConfirmationOutcome, feedback?: string) => {
    // Use the checkpoint's nodeId directly, fall back to first awaiting node
    const awaitingConfirmationNodes = nodes.filter((n) => n.status === "awaiting_user_confirmation");
    const checkpointNodeId = pendingCheckpointData?.nodeId;
    const targetNodeId = checkpointNodeId || awaitingConfirmationNodes[0]?.id;
    if (!targetNodeId) return;
    await onConfirm(targetNodeId, outcome, feedback);
  };

  // Fallback resume handler — for awaiting_user_confirmation with no checkpoint
  const handleFallbackResume = async (outcome: ConfirmationOutcome, feedback?: string) => {
    // Find ANY node we can use as target — prefer awaiting_user_confirmation, then last completed
    const awaitingNodes = nodes.filter((n) => n.status === "awaiting_user_confirmation");
    const lastCompleted = [...nodes].reverse().find((n) => n.status === "completed");
    const targetNodeId = awaitingNodes[0]?.id || lastCompleted?.id;
    if (!targetNodeId) return;
    await onConfirm(targetNodeId, outcome, feedback);
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-border/50">
        <Brain className="h-4 w-4 text-purple-500" />
        <span className="text-sm font-medium flex-1">{assistantLabel}</span>
        <Badge
          variant={
            isRunning ? "default"
              : isAwaitingConfirmation ? "outline"
                : isCompleted ? "secondary"
                  : isFailed ? "destructive"
                    : "secondary"
          }
          className="text-[10px]"
        >
          {zhLabel(session.status)}
        </Badge>
      </div>

      {/* Messages */}
      <ScrollArea className="flex-1 min-h-0" ref={scrollRef}>
        <div className="p-3 space-y-3">
          {visibleMessages.map((msg) => {
            const relatedNode = msg.relatedNodeId
              ? nodes.find(n => n.id === msg.relatedNodeId) ?? null
              : null;
            const relatedArts = msg.relatedArtifactIds.length > 0
              ? artifacts.filter(a => msg.relatedArtifactIds.includes(a.id))
              : [];

            return (
              <div
                key={msg.id}
                className={`flex gap-2 ${msg.role === "user" ? "justify-end" : "justify-start"}`}
              >
                {msg.role !== "user" && (
                  <div className="shrink-0 h-6 w-6 rounded-full bg-purple-100 dark:bg-purple-900 flex items-center justify-center">
                    <Brain className="h-3.5 w-3.5 text-purple-600 dark:text-purple-300" />
                  </div>
                )}
                <div className="max-w-[85%] space-y-1">
                  <div
                    className={`dr-msg-body rounded-lg px-3 py-2 text-sm whitespace-pre-wrap ${
                      msg.role === "user"
                        ? "bg-primary text-primary-foreground"
                        : "bg-muted"
                    }`}
                  >
                    {msg.content}
                  </div>
                  {/* Related node/artifact chips */}
                  {msg.role !== "user" && (relatedNode || relatedArts.length > 0) && (
                    <div className="flex flex-wrap gap-1 px-1">
                      {relatedNode && (
                        <Badge variant="outline" className="text-[9px]">
                          {zhLabel(getNodeDisplayLabel(relatedNode.label)).slice(0, 30)}{zhLabel(getNodeDisplayLabel(relatedNode.label)).length > 30 ? "..." : ""}
                        </Badge>
                      )}
                      {relatedArts.map(a => (
                        <Badge key={a.id} variant="outline" className="text-[9px]">
                          {zhLabel(a.artifactType)}
                        </Badge>
                      ))}
                    </div>
                  )}
                  {msg.role !== "user" && msg.content ? (
                    <MessageActionBar text={msg.content} createdAt={msg.createdAt}
                      feedbackTarget={msg.role === "main_brain"
                        ? { source: "research", workspaceId: session.workspaceId, sessionId: session.id, replyId: msg.id }
                        : undefined}
                      billingUsage={readReplyUsage(msg.metadata) ?? (msg.metadata?.interfaceOnly === true
                        ? { status: "settled", credits: 0, tokens: 0 } : undefined)} />
                  ) : null}
                </div>
                {msg.role === "user" && (
                  <div className="shrink-0 h-6 w-6 rounded-full bg-blue-100 dark:bg-blue-900 flex items-center justify-center">
                    <User className="h-3.5 w-3.5 text-blue-600 dark:text-blue-300" />
                  </div>
                )}
              </div>
            );
          })}

          {questions.length > 0 && !pendingContent && (
            <aside className="rounded-lg border border-border bg-muted p-3 text-sm">
              <p className="mb-2 font-medium">研究员的问题</p>
              <ul className="list-disc space-y-1 pl-5">
                {questions.map((question, index) => <li key={index}>{question}</li>)}
              </ul>
            </aside>
          )}
          {pendingContent && (
            <div className="flex justify-end gap-2">
              <div className="max-w-[85%] min-w-0 space-y-2">
                <div className="whitespace-pre-wrap break-words rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground">{pendingContent}</div>
                <CreditLimitNotice onRetry={!sending && !isTerminal ? () => void handleSend(true) : undefined} />
              </div>
              <div className="flex size-6 shrink-0 items-center justify-center rounded-full bg-blue-100 dark:bg-blue-900">
                <User className="size-3.5 text-blue-600 dark:text-blue-300" />
              </div>
            </div>
          )}

          {/* Running indicator：给出明确进度与预期，避免用户误以为卡死。 */}
          {isRunning && (
            <div className="dr-running-hint">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin" />
              <div>
                <div className="dr-running-title">研究正在推进…</div>
                <div className="dr-running-sub">
                  {completedStepCount > 0 ? `已完成 ${completedStepCount} 步；` : ""}
                  首次运行通常需要 30–60 秒，结果出来后会在这里展示并等待你确认。
                </div>
              </div>
            </div>
          )}

          {/* Checkpoint review panel */}
          {isAwaitingConfirmation && pendingCheckpoint && (
            <CheckpointReview
              checkpoint={pendingCheckpointData!}
              artifacts={artifacts}
              onConfirm={handleCheckpointConfirm}
            />
          )}

          {/* Fallback confirmation panel — awaiting but no checkpoint artifact */}
          {isAwaitingConfirmation && !pendingCheckpoint && (
            <div className="border border-amber-300 dark:border-amber-700 rounded-lg bg-amber-50/50 dark:bg-amber-950/30 p-4 space-y-3">
              <div className="flex items-center gap-2">
                <div className="h-2 w-2 rounded-full bg-amber-500 animate-pulse shrink-0" />
                <span className="text-sm font-semibold text-amber-900 dark:text-amber-100">
                  等待你的决定
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                当前研究任务已暂停，等待你的输入。你可以继续，让研究员选择下一步工作流，或停止研究。
              </p>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  className="h-7 px-3 text-xs gap-1.5"
                  onClick={() => handleFallbackResume("confirmed")}
                >
                  <PlayCircle className="h-3.5 w-3.5" />
                  继续
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-3 text-xs gap-1.5"
                  onClick={() => handleFallbackResume("revision_requested")}
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  修改
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 px-3 text-xs gap-1.5 text-red-600"
                  onClick={() => handleFallbackResume("stopped")}
                >
                  <Square className="h-3.5 w-3.5" />
                  停止
                </Button>
              </div>
            </div>
          )}

          {/* Completed state — show final report */}
          {isCompleted && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 p-3 bg-green-50 dark:bg-green-950/50 rounded-lg border border-green-200 dark:border-green-800">
                <CheckCircle className="h-4 w-4 text-green-600 dark:text-green-400 shrink-0" />
                <div className="min-w-0">
                  <span className="text-sm font-medium text-green-800 dark:text-green-200">
                    研究完成
                  </span>
                  {finalReportCitationCoverage && (
                    <div className="mt-1 text-[11px] text-green-700 dark:text-green-300">
                      引用 {finalReportCitationCoverage.citedCitationCount}/{finalReportCitationCoverage.availableCitationCount}
                      {" · "}
                      目标 {finalReportCitationCoverage.minimumRequiredCitationCount}
                      {" · "}
                      {finalReportCitationCoverage.hasReferencesSection ? "包含参考文献" : "缺少参考文献"}
                    </div>
                  )}
                </div>
              </div>

              {finalReportArtifact ? (
                <div className="border rounded-lg p-4 bg-background">
                  <ArtifactViewer artifact={finalReportArtifact} />
                  {reportUsage && <p className="mt-3 text-right text-xs text-muted-foreground">{reportUsage}</p>}
                </div>
              ) : (
                <div className="text-xs text-muted-foreground p-3 bg-muted rounded-lg">
                  <div className="flex items-center gap-2 mb-2">
                    <FileText className="h-3.5 w-3.5" />
                    <span className="font-medium">未找到最终报告产物。</span>
                  </div>
                  <p>
                    你可以在「研究路线」标签页中打开节点，查看所有研究产物。
                    寻找类型为 &quot;final_report&quot; 或 &quot;synthesize&quot; 的节点，即可找到研究结论。
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Failed state */}
          {isFailed && (
            <div className="flex items-center gap-2 p-3 bg-red-50 dark:bg-red-950/50 rounded-lg border border-red-200 dark:border-red-800">
              <XCircle className="h-4 w-4 text-red-600 dark:text-red-400 shrink-0" />
              <div className="text-sm">
                <span className="font-medium text-red-800 dark:text-red-200">研究失败</span>
                {session.error && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1">{session.error}</p>
                )}
              </div>
            </div>
          )}

          {/* Cancelled state */}
          {isCancelled && (
            <div className="flex items-center gap-2 p-3 bg-gray-50 dark:bg-gray-900/50 rounded-lg border border-gray-200 dark:border-gray-700">
              <XCircle className="h-4 w-4 text-gray-500 shrink-0" />
              <span className="text-sm font-medium text-gray-600 dark:text-gray-400">
                研究已取消
              </span>
            </div>
          )}

          {/* Stopped by user */}
          {isStopped && (
            <div className="flex items-center gap-2 p-3 bg-gray-50 dark:bg-gray-900/50 rounded-lg border border-gray-200 dark:border-gray-700">
              <XCircle className="h-4 w-4 text-gray-500 shrink-0" />
              <span className="text-sm font-medium text-gray-600 dark:text-gray-400">
                研究已被用户停止
              </span>
            </div>
          )}
        </div>
      </ScrollArea>

      {/* Approval panel (legacy, for awaiting_approval nodes) */}
      {awaitingApprovalNodes.length > 0 && (
        <div className="px-3 py-2 border-t border-border/50 bg-yellow-50 dark:bg-yellow-950 space-y-2">
          <div className="text-xs font-medium text-yellow-800 dark:text-yellow-200">
            需要批准
          </div>
          {awaitingApprovalNodes.map((node) => (
            <div key={node.id} className="flex items-center gap-2">
              <span className="text-xs flex-1 truncate">{zhLabel(getNodeDisplayLabel(node.label))}</span>
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[10px] text-green-600"
                onClick={() => onApprove(node.id, true)}
              >
                <CheckCircle className="h-3 w-3 mr-1" />
                批准
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-[10px] text-red-600"
                onClick={() => onApprove(node.id, false)}
              >
                <XCircle className="h-3 w-3 mr-1" />
                拒绝
              </Button>
            </div>
          ))}
        </div>
      )}

      {/* Input — hidden when session is in a terminal state */}
      {!isTerminal && (
        <div className="p-3 border-t border-border/50">
          <div className="flex gap-2">
            <Textarea
              value={input}
              disabled={Boolean(pendingContent)}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={`给${assistantLabel}发送消息…`}
              className="min-h-[40px] max-h-[120px] resize-none text-sm"
              rows={1}
            />
            <Button
              size="icon"
              onClick={() => void handleSend()}
              disabled={!input.trim() || sending || Boolean(pendingContent) || !pendingKey}
              className="shrink-0 h-10 w-10"
            >
              <Send className="h-4 w-4" />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
});
