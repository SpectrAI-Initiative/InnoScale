"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ArtifactViewer } from "./artifact-viewer";
import { formatModelRouteName } from "@/lib/ai/models";
import { Bot, CheckCircle, Clock, Loader2, Send, User, XCircle, Zap } from "lucide-react";
import {
  buildNodeTranscriptMetadata,
  getNodeTranscriptKind,
  hasNodeTranscriptKind,
  serializeTranscriptPayload,
  type NodeTranscriptKind,
} from "@/lib/deep-research/node-transcript";
import { getNodeDisplayLabel, getStructuredRoleDisplayName } from "@/lib/deep-research/role-registry";
import type {
  DeepResearchMessage,
  DeepResearchNode,
  DeepResearchArtifact,
  DeepResearchEvent,
} from "@/lib/deep-research/types";

interface NodeDetailDrawerProps {
  node: DeepResearchNode | null;
  messages: DeepResearchMessage[];
  artifacts: DeepResearchArtifact[];
  events: DeepResearchEvent[];
  open: boolean;
  onClose: () => void;
  onApprove?: (nodeId: string, approved: boolean, feedback?: string) => Promise<void>;
  onSendMessage?: (
    content: string,
    options?: {
      relatedNodeId?: string;
      metadata?: Record<string, unknown>;
      relatedArtifactIds?: string[];
    },
  ) => Promise<boolean>;
}

type TranscriptEntry = {
  id: string;
  kind: NodeTranscriptKind;
  content: string;
  createdAt: string;
  relatedArtifactIds: string[];
  synthetic: boolean;
};

// 界面展示用的中文化映射，不改变后端数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
  // 节点类型
  intake: "需求接收",
  plan: "规划",
  evidence_gather: "证据检索",
  evidence_extract: "证据提取",
  summarize: "摘要整理",
  synthesize: "综合归纳",
  synthesize_claims: "论断综合",
  review: "审核",
  audit: "审计",
  validation_plan: "验证计划",
  resource_request: "资源申请",
  execute: "执行",
  monitor: "监控",
  result_collect: "结果收集",
  result_compare: "结果对比",
  approve: "批准",
  final_report: "最终报告",
  retrieve: "检索",
  data_download: "数据下载",
  preprocess: "预处理",
  skill_route: "技能路由",
  debate: "辩论",
  pivot_refine: "方向调整",
  claim_verify: "论断核验",
  experiment_repair: "实验修复",
  hardware_detect: "硬件检测",
  sentinel_check: "哨兵检查",
  // 产物类型
  research_brief: "研究简报",
  evidence_card: "证据卡片",
  structured_summary: "结构化摘要",
  reviewer_packet: "审核数据包",
  review_assessment: "审核评估",
  main_brain_audit: "研究员审计",
  provisional_conclusion: "临时结论",
  execution_manifest: "执行清单",
  execution_plan: "执行计划",
  step_result: "步骤结果",
  memory_profile: "记忆档案",
  memory_snapshot: "记忆快照",
  memory_index: "记忆索引",
  task_graph: "任务图",
  checkpoint: "检查点",
  task_board: "任务看板",
  collaboration_packet: "协作数据包",
  role_specification: "角色规格",
  protocol_graph: "协议图",
  json: "JSON 数据",
  // 事件类型
  session_created: "会话已创建",
  node_created: "节点已创建",
  node_started: "节点已开始",
  node_completed: "节点已完成",
  node_failed: "节点失败",
  artifact_created: "产物已生成",
  user_message: "用户消息",
  brain_response: "研究员回复",
  approval_requested: "请求批准",
  approval_granted: "已批准",
  approval_denied: "已拒绝",
  session_completed: "会话已完成",
  session_failed: "会话失败",
  checkpoint_created: "检查点已创建",
  confirmation_requested: "请求确认",
  user_confirmed: "用户已确认",
  user_requested_revision: "用户要求修改",
  user_requested_branch: "用户要求创建分支",
  user_rejected_result: "用户拒绝结果",
  user_requested_stop: "用户要求停止",
  user_approved_execution: "用户批准执行",
  user_approved_remote_submission: "用户批准远程提交",
  literature_round_started: "文献轮次已开始",
  literature_round_completed: "文献轮次已完成",
  review_started: "审核已开始",
  review_completed: "审核已完成",
  execution_submitted: "执行已提交",
  execution_completed: "执行已完成",
  resource_requested: "已申请资源",
  resource_acquired: "已获取资源",
  requirement_changed: "需求已变更",
  nodes_superseded: "节点已被取代",
  consistency_check: "一致性检查",
  skill_routing_completed: "技能路由已完成",
  synthesis_completed: "综合已完成",
  execution_plan_created: "执行计划已创建",
  data_download_completed: "数据下载已完成",
  debate_round_started: "辩论轮次已开始",
  debate_round_completed: "辩论轮次已完成",
  pivot_initiated: "已启动方向调整",
  refine_initiated: "已启动优化",
  claim_verified: "论断已核实",
  claim_fabricated: "论断存疑",
  repair_cycle_initiated: "已启动修复流程",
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
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

const STATUS_BADGES: Record<string, { variant: "default" | "secondary" | "outline" | "destructive"; label: string }> = {
  pending: { variant: "secondary", label: "待处理" },
  queued: { variant: "secondary", label: "排队中" },
  running: { variant: "default", label: "执行中" },
  completed: { variant: "default", label: "已完成" },
  failed: { variant: "destructive", label: "失败" },
  skipped: { variant: "secondary", label: "已跳过" },
  awaiting_approval: { variant: "outline", label: "等待批准" },
  awaiting_user_confirmation: { variant: "outline", label: "等待确认" },
  superseded: { variant: "secondary", label: "已被取代" },
};

function inferTranscriptKind(message: DeepResearchMessage): NodeTranscriptKind {
  const explicitKind = getNodeTranscriptKind(message);
  if (explicitKind) {
    return explicitKind;
  }
  if (message.role === "user") {
    return "input";
  }
  if (message.role === "main_brain") {
    return "output";
  }
  return "status";
}

function buildTranscriptEntries(
  node: DeepResearchNode,
  nodeMessages: DeepResearchMessage[],
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = nodeMessages.map((message) => ({
    id: message.id,
    kind: inferTranscriptKind(message),
    content: message.content,
    createdAt: message.createdAt,
    relatedArtifactIds: message.relatedArtifactIds,
    synthetic: false,
  }));

  if (node.input && !hasNodeTranscriptKind(nodeMessages, "input")) {
    entries.push({
      id: `${node.id}-input`,
      kind: "input",
      content: serializeTranscriptPayload(node.input),
      createdAt: node.createdAt,
      relatedArtifactIds: [],
      synthetic: true,
    });
  }

  if (node.output && !hasNodeTranscriptKind(nodeMessages, "output")) {
    entries.push({
      id: `${node.id}-output`,
      kind: "output",
      content: serializeTranscriptPayload(node.output),
      createdAt: node.completedAt ?? node.updatedAt,
      relatedArtifactIds: [],
      synthetic: true,
    });
  }

  if (node.error && !hasNodeTranscriptKind(nodeMessages, "error")) {
    entries.push({
      id: `${node.id}-error`,
      kind: "error",
      content: node.error,
      createdAt: node.completedAt ?? node.updatedAt,
      relatedArtifactIds: [],
      synthetic: true,
    });
  }

  if (
    node.status === "running"
    && !hasNodeTranscriptKind(nodeMessages, "status")
  ) {
    entries.push({
      id: `${node.id}-running`,
      kind: "status",
      content: `执行器正在运行「${zhLabel(node.nodeType)}」节点。`,
      createdAt: node.startedAt ?? node.updatedAt,
      relatedArtifactIds: [],
      synthetic: true,
    });
  }

  return entries.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
}

function DrawerSection({
  title,
  children,
  titleClassName = "text-xs font-semibold uppercase text-muted-foreground",
}: {
  title: string;
  children: React.ReactNode;
  titleClassName?: string;
}) {
  return (
    <div className="space-y-1">
      <h4 className={titleClassName}>{title}</h4>
      {children}
    </div>
  );
}

function DrawerEmptyState({ children }: { children: React.ReactNode }) {
  return (
    <div className="py-8 text-center text-xs text-muted-foreground">
      {children}
    </div>
  );
}

function TranscriptBubble({
  entry,
  artifactLabels,
  actorLabel,
}: {
  entry: TranscriptEntry;
  artifactLabels: string[];
  actorLabel: string;
}) {
  if (entry.kind === "status") {
    return (
      <div className="flex items-center justify-center gap-2 text-[11px] text-muted-foreground">
        <Badge variant="outline" className="text-[9px] uppercase">
          状态
        </Badge>
        <span>{entry.content}</span>
      </div>
    );
  }

  const isInput = entry.kind === "input";
  const isError = entry.kind === "error";

  return (
    <div className={`flex gap-2 ${isInput ? "justify-end" : "justify-start"}`}>
      {isInput && (
        <div className="order-2 mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-primary/15 text-primary">
          <User className="h-3.5 w-3.5" />
        </div>
      )}
      {!isInput && (
        <div className={`mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${isError ? "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300" : "bg-sky-100 text-sky-700 dark:bg-sky-950 dark:text-sky-300"}`}>
          {isError ? <XCircle className="h-3.5 w-3.5" /> : <Bot className="h-3.5 w-3.5" />}
        </div>
      )}
      <div className={`max-w-[88%] space-y-1 ${isInput ? "order-1" : ""}`}>
        <div
          className={`rounded-lg border px-3 py-2 ${
            isInput
              ? "border-primary/20 bg-primary text-primary-foreground"
              : isError
                ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950 dark:text-red-100"
                : "border-border bg-muted"
          }`}
        >
          <div className="mb-1 flex items-center gap-2 text-[10px] uppercase tracking-wide opacity-80">
            <span>{isInput ? "用户" : isError ? "错误" : actorLabel}</span>
            {entry.synthetic && <span>快照</span>}
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap break-words text-[11px] font-mono">
            {entry.content}
          </pre>
        </div>
        {(artifactLabels.length > 0 || entry.createdAt) && (
          <div className={`flex flex-wrap items-center gap-1 px-1 text-[10px] text-muted-foreground ${isInput ? "justify-end" : "justify-start"}`}>
            <span>{new Date(entry.createdAt).toLocaleTimeString()}</span>
            {artifactLabels.map((label) => (
              <Badge key={`${entry.id}-${label}`} variant="outline" className="text-[9px]">
                {label}
              </Badge>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function NodeDetailDrawer({
  node,
  messages,
  artifacts,
  events,
  open,
  onClose,
  onApprove,
  onSendMessage,
}: NodeDetailDrawerProps) {
  const transcriptRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const nodeArtifacts = useMemo(
    () => (node ? artifacts.filter((artifact) => artifact.nodeId === node.id) : []),
    [artifacts, node],
  );
  const nodeEvents = useMemo(
    () => (node ? events.filter((event) => event.nodeId === node.id) : []),
    [events, node],
  );
  const nodeMessages = useMemo(
    () => (node ? messages.filter((message) => message.relatedNodeId === node.id) : []),
    [messages, node],
  );
  const transcriptEntries = useMemo(
    () => (node ? buildTranscriptEntries(node, nodeMessages) : []),
    [node, nodeMessages],
  );
  const artifactTypeById = useMemo(
    () => new Map(nodeArtifacts.map((artifact) => [artifact.id, artifact.artifactType])),
    [nodeArtifacts],
  );

  useEffect(() => {
    if (open && transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [open, transcriptEntries.length]);

  useEffect(() => {
    setDraft("");
    setSending(false);
  }, [node?.id, open]);

  if (!node) return null;

  const statusInfo = STATUS_BADGES[node.status] || STATUS_BADGES.pending;
  const actorLabel = zhLabel(getStructuredRoleDisplayName(node.assignedRole, node.nodeType));
  const canSendMessage = Boolean(onSendMessage);

  const handleSendTranscriptMessage = async () => {
    const content = draft.trim();
    if (!content || !onSendMessage || sending) {
      return;
    }

    setSending(true);
    try {
      const saved = await onSendMessage(content, {
        relatedNodeId: node.id,
        metadata: buildNodeTranscriptMetadata(node, "input", {
          source: "node_detail_drawer_user",
        }),
      });
      if (saved) setDraft((current) => current === draft ? "" : current);
    } finally {
      setSending(false);
    }
  };

  const handleDraftKeyDown = async (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      await handleSendTranscriptMessage();
    }
  };

  return (
    <Sheet open={open} onOpenChange={(isOpen) => !isOpen && onClose()}>
      <SheetContent side="right" className="w-[500px] sm:w-[620px] border-l-2 p-0 shadow-[-18px_0_48px_rgba(15,23,42,0.14)]">
        <SheetHeader className="px-4 py-3 border-b">
          <div className="flex items-center gap-2">
            <SheetTitle className="text-sm flex-1 truncate">{zhLabel(getNodeDisplayLabel(node.label))}</SheetTitle>
            <Badge variant={statusInfo.variant}>{statusInfo.label}</Badge>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>{zhLabel(node.nodeType)}</span>
            <span>&middot;</span>
            <span>{zhLabel(getStructuredRoleDisplayName(node.assignedRole, node.nodeType))}</span>
            {node.assignedModel && (
              <>
                <span>&middot;</span>
                <span>{formatModelRouteName(node.assignedModel)}</span>
              </>
            )}
          </div>
        </SheetHeader>

        {/* Approval buttons */}
        {node.status === "awaiting_approval" && onApprove && (
          <div className="px-4 py-2 border-b bg-yellow-50 dark:bg-yellow-950 flex items-center gap-2">
            <Button
              size="sm"
              className="h-7 px-3 text-xs gap-1"
              onClick={() => onApprove(node.id, true)}
            >
              <CheckCircle className="h-3.5 w-3.5" />
              批准
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="h-7 px-3 text-xs gap-1 text-red-600"
              onClick={() => onApprove(node.id, false)}
            >
              <XCircle className="h-3.5 w-3.5" />
              拒绝
            </Button>
          </div>
        )}

        <Tabs key={node.id} defaultValue="conversation" className="flex-1">
          <TabsList className="w-full justify-start rounded-none border-b px-4">
            <TabsTrigger value="conversation" className="text-xs">
              对话记录 ({transcriptEntries.length})
            </TabsTrigger>
            <TabsTrigger value="details" className="text-xs">详情</TabsTrigger>
            <TabsTrigger value="artifacts" className="text-xs">
              产物 ({nodeArtifacts.length})
            </TabsTrigger>
            <TabsTrigger value="events" className="text-xs">
              事件 ({nodeEvents.length})
            </TabsTrigger>
          </TabsList>

          <ScrollArea className="h-[calc(100vh-260px)]" ref={transcriptRef}>
            <TabsContent value="conversation" className="px-4 py-3 mt-0">
              <div className="space-y-3">
                {transcriptEntries.length === 0 ? (
                  <div className="rounded-lg border border-dashed p-4 text-center text-xs text-muted-foreground">
                    该节点暂无执行记录
                  </div>
                ) : (
                  transcriptEntries.map((entry) => {
                    const artifactLabels = entry.relatedArtifactIds.flatMap((artifactId) => {
                      const artifactType = artifactTypeById.get(artifactId);
                      return artifactType ? [zhLabel(artifactType)] : [];
                    });

                    return (
                      <TranscriptBubble
                        key={entry.id}
                        entry={entry}
                        artifactLabels={artifactLabels}
                        actorLabel={actorLabel}
                      />
                    );
                  })
                )}
                {node.status === "running" && (
                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>执行器运行期间将实时轮询更新。</span>
                  </div>
                )}
              </div>
            </TabsContent>

            <TabsContent value="details" className="px-4 py-3 space-y-4 mt-0">
              {/* Timing */}
              <DrawerSection title="时间信息" titleClassName="text-xs font-semibold uppercase text-muted-foreground">
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="flex items-center gap-1">
                    <Clock className="h-3 w-3 text-muted-foreground" />
                    <span className="text-muted-foreground">创建时间：</span>
                    <span>{new Date(node.createdAt).toLocaleTimeString()}</span>
                  </div>
                  {node.startedAt && (
                    <div className="flex items-center gap-1">
                      <Zap className="h-3 w-3 text-muted-foreground" />
                      <span className="text-muted-foreground">开始时间：</span>
                      <span>{new Date(node.startedAt).toLocaleTimeString()}</span>
                    </div>
                  )}
                  {node.completedAt && (
                    <div className="flex items-center gap-1">
                      <CheckCircle className="h-3 w-3 text-muted-foreground" />
                      <span className="text-muted-foreground">完成时间：</span>
                      <span>{new Date(node.completedAt).toLocaleTimeString()}</span>
                    </div>
                  )}
                </div>
              </DrawerSection>

              {/* Dependencies */}
              {node.dependsOn.length > 0 && (
                <DrawerSection title="前置依赖">
                  <div className="flex flex-wrap gap-1">
                    {node.dependsOn.map((id) => (
                      <Badge key={id} variant="outline" className="text-[10px] font-mono">
                        {id.slice(0, 8)}
                      </Badge>
                    ))}
                  </div>
                </DrawerSection>
              )}

              {/* Retry info */}
              {node.retryCount > 0 && (
                <DrawerSection title="重试信息">
                  <div className="text-xs">第 {node.retryCount + 1} 次尝试</div>
                </DrawerSection>
              )}

              {/* Error */}
              {node.error && (
                <DrawerSection title="错误" titleClassName="text-xs font-semibold uppercase text-red-600">
                  <pre className="text-xs bg-red-50 dark:bg-red-950 text-red-800 dark:text-red-200 p-2 rounded">
                    {node.error}
                  </pre>
                </DrawerSection>
              )}
            </TabsContent>

            <TabsContent value="artifacts" className="px-4 py-3 space-y-4 mt-0">
              {nodeArtifacts.length === 0 ? (
                <DrawerEmptyState>该节点暂无产物</DrawerEmptyState>
              ) : (
                nodeArtifacts.map((artifact) => (
                  <div key={artifact.id} className="border rounded-lg p-3">
                    <ArtifactViewer artifact={artifact} />
                  </div>
                ))
              )}
            </TabsContent>

            <TabsContent value="events" className="px-4 py-3 mt-0">
              {nodeEvents.length === 0 ? (
                <DrawerEmptyState>该节点暂无事件</DrawerEmptyState>
              ) : (
                <div className="space-y-2">
                  {nodeEvents.map((event) => (
                    <div key={event.id} className="flex items-start gap-2 text-xs">
                      <span className="text-muted-foreground shrink-0 font-mono">
                        {new Date(event.createdAt).toLocaleTimeString()}
                      </span>
                      <Badge variant="outline" className="text-[9px] shrink-0">
                        {zhLabel(event.eventType)}
                      </Badge>
                      {event.payload && (
                        <span className="text-muted-foreground truncate">
                          {JSON.stringify(event.payload).slice(0, 80)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>
          </ScrollArea>
        </Tabs>
        <div className="border-t bg-background/95 px-4 py-3">
          <div className="mb-2 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>在此向该节点发送定向消息。</span>
            <span>{canSendMessage ? "按 Cmd/Ctrl+Enter 发送" : "当前无法发送消息"}</span>
          </div>
          <div className="flex items-end gap-2">
            <Textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={handleDraftKeyDown}
              placeholder={`给「${zhLabel(getNodeDisplayLabel(node.label))}」发送消息…`}
              className="min-h-[84px] resize-none text-xs"
              disabled={!canSendMessage || sending}
            />
            <Button
              type="button"
              size="sm"
              className="h-9 shrink-0 gap-1.5"
              disabled={!canSendMessage || sending || draft.trim().length === 0}
              onClick={() => void handleSendTranscriptMessage()}
            >
              {sending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
              <span className="text-xs">发送</span>
            </Button>
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}
