"use client";

import { useMemo } from "react";
import type { DeepResearchNode } from "@/lib/deep-research/types";
import { formatModelRouteName } from "@/lib/ai/models";
import { Badge } from "@/components/ui/badge";
import {
  getNodeDisplayLabel,
  getStructuredRoleDisplayName,
  getRoleColorToken,
} from "@/lib/deep-research/role-registry";
import {
  Activity,
  BookOpen,
  Brain,
  CheckCircle,
  ClipboardList,
  Eye,
  FileText,
  Filter,
  FolderDown,
  GitCompare,
  Play,
  Search,
  Send,
  Server,
  ShieldCheck,
  Sparkles,
} from "lucide-react";

interface WorkflowGraphProps {
  nodes: DeepResearchNode[];
  onNodeSelect: (nodeId: string) => void;
}

// 界面展示用的中文化映射，不改变后端数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
  // 节点状态
  pending: "待处理",
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  skipped: "已跳过",
  awaiting_approval: "等待批准",
  awaiting_user_confirmation: "等待确认",
  superseded: "已被取代",
  // 节点类型
  intake: "需求接收",
  plan: "规划",
  evidence_gather: "证据检索",
  evidence_extract: "证据提取",
  summarize: "摘要整理",
  synthesize: "综合归纳",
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

const NODE_ICONS: Record<string, React.ElementType> = {
  intake: BookOpen,
  plan: Brain,
  evidence_gather: Search,
  evidence_extract: Filter,
  summarize: FileText,
  synthesize: Sparkles,
  review: Eye,
  audit: ShieldCheck,
  validation_plan: ClipboardList,
  resource_request: Server,
  execute: Play,
  monitor: Activity,
  result_collect: FolderDown,
  result_compare: GitCompare,
  approve: CheckCircle,
  final_report: FileText,
};

const STATUS_STYLES: Record<string, { dot: string; badge: string; line: string }> = {
  pending: {
    dot: "bg-slate-400 ring-slate-200",
    badge: "border-slate-300 bg-slate-50 text-slate-700",
    line: "bg-slate-300",
  },
  queued: {
    dot: "bg-stone-500 ring-stone-200",
    badge: "border-stone-300 bg-stone-50 text-stone-700",
    line: "bg-stone-300",
  },
  running: {
    dot: "bg-sky-500 ring-sky-200",
    badge: "border-sky-300 bg-sky-50 text-sky-700",
    line: "bg-sky-300",
  },
  completed: {
    dot: "bg-emerald-500 ring-emerald-200",
    badge: "border-emerald-300 bg-emerald-50 text-emerald-700",
    line: "bg-emerald-300",
  },
  failed: {
    dot: "bg-rose-500 ring-rose-200",
    badge: "border-rose-300 bg-rose-50 text-rose-700",
    line: "bg-rose-300",
  },
  skipped: {
    dot: "bg-zinc-400 ring-zinc-200",
    badge: "border-zinc-300 bg-zinc-50 text-zinc-700",
    line: "bg-zinc-300",
  },
  awaiting_approval: {
    dot: "bg-amber-500 ring-amber-200",
    badge: "border-amber-300 bg-amber-50 text-amber-700",
    line: "bg-amber-300",
  },
  awaiting_user_confirmation: {
    dot: "bg-orange-500 ring-orange-200",
    badge: "border-orange-300 bg-orange-50 text-orange-700",
    line: "bg-orange-300",
  },
  superseded: {
    dot: "bg-zinc-300 ring-zinc-100",
    badge: "border-zinc-200 bg-zinc-50 text-zinc-500",
    line: "bg-zinc-200",
  },
};

type RoadmapItem = {
  node: DeepResearchNode;
  dependsLabels: string[];
  childCount: number;
  createdLabel: string;
};

export function WorkflowGraph({ nodes, onNodeSelect }: WorkflowGraphProps) {
  const roadmap = useMemo(() => buildRoadmapItems(nodes), [nodes]);

  if (roadmap.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        暂无研究进展。启动研究后即可查看执行轨迹。
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto bg-[linear-gradient(180deg,rgba(15,23,42,0.02),transparent_24%)]">
      <div className="mx-auto flex max-w-5xl flex-col gap-2 p-4">
        <div className="rounded-xl border border-border/60 bg-muted/20 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-sm font-semibold">研究进展</div>
              <p className="mt-1 text-xs text-muted-foreground">
                本次自动研究会话的执行轨迹。点击任意节点，可查看其消息、产物和执行历史。
              </p>
            </div>
            <Badge variant="outline" className="text-[10px]">
              {roadmap.length} 个节点
            </Badge>
          </div>
        </div>

        <div className="rounded-2xl border border-border/60 bg-background/90 shadow-sm">
          {roadmap.map((item, index) => (
            <RoadmapRow
              key={item.node.id}
              item={item}
              isFirst={index === 0}
              isLast={index === roadmap.length - 1}
              onSelect={onNodeSelect}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function RoadmapRow({
  item,
  isFirst,
  isLast,
  onSelect,
}: {
  item: RoadmapItem;
  isFirst: boolean;
  isLast: boolean;
  onSelect: (nodeId: string) => void;
}) {
  const { node, dependsLabels, childCount, createdLabel } = item;
  const Icon = NODE_ICONS[node.nodeType] || Brain;
  const styles = STATUS_STYLES[node.status] ?? STATUS_STYLES.pending;
  const assignedRoleLabel = zhLabel(getStructuredRoleDisplayName(node.assignedRole, node.nodeType));

  return (
    <button
      type="button"
      onClick={() => onSelect(node.id)}
      className="group flex w-full items-stretch gap-0 text-left transition-colors hover:bg-muted/30"
    >
      <div className="relative flex w-20 shrink-0 items-center justify-center">
        {!isFirst && <div className={`absolute left-1/2 top-0 h-1/2 w-px -translate-x-1/2 ${styles.line}`} />}
        {!isLast && <div className={`absolute left-1/2 bottom-0 h-1/2 w-px -translate-x-1/2 ${styles.line}`} />}
        <div className={`relative z-10 h-3.5 w-3.5 rounded-full ring-4 ${styles.dot} ${node.status === "running" ? "animate-pulse" : ""}`} />
        {node.dependsOn.length > 0 && (
          <div className="absolute left-[calc(50%+10px)] top-1/2 h-px w-4 -translate-y-1/2 bg-border/80" />
        )}
      </div>

      <div className={`flex-1 border-l border-border/60 px-4 py-3 ${isLast ? "" : "border-b"} border-border/60`}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className={`min-w-0 break-words leading-snug text-sm font-semibold ${node.status === "superseded" ? "line-through text-muted-foreground" : ""}`}>
                {zhLabel(getNodeDisplayLabel(node.label))}
              </span>
              <Badge variant="outline" className={`text-[10px] ${styles.badge}`}>
                {zhLabel(node.status)}
              </Badge>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <Badge className={`text-[10px] ${getRoleColorToken(node.assignedRole, node.nodeType)}`}>
                {assignedRoleLabel}
              </Badge>
              <Badge variant="outline" className="text-[10px] font-mono">
                {node.id.slice(0, 8)}
              </Badge>
              <Badge variant="outline" className="text-[10px]">
                {zhLabel(node.nodeType)}
              </Badge>
                  {node.assignedModel && (
                    <span className="max-w-full break-all text-[10px] text-muted-foreground font-mono">
                      {formatModelRouteName(node.assignedModel)}
                    </span>
                  )}
            </div>

            <div className="mt-3 grid gap-2 text-xs text-muted-foreground md:grid-cols-3">
              <div className="min-w-0">
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-foreground/70">
                  触发方式
                </div>
                <div className="break-words leading-relaxed">{createdLabel}</div>
              </div>
              <div className="min-w-0">
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-foreground/70">
                  前置依赖
                </div>
                <div className="break-words leading-relaxed">
                  {dependsLabels.length > 0 ? dependsLabels.join("、") : "根节点"}
                </div>
              </div>
              <div className="min-w-0">
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-foreground/70">
                  下游
                </div>
                <div>{childCount} 个关联节点</div>
              </div>
            </div>
          </div>

          <div className="hidden shrink-0 items-center gap-1 text-[10px] text-muted-foreground md:flex">
            <Send className="h-3 w-3" />
            <span className="group-hover:text-foreground">查看详情</span>
          </div>
        </div>
      </div>
    </button>
  );
}

function buildRoadmapItems(nodes: DeepResearchNode[]): RoadmapItem[] {
  const nodeMap = new Map(nodes.map((node) => [node.id, node]));
  const childCountMap = new Map<string, number>();

  for (const node of nodes) {
    for (const depId of node.dependsOn) {
      childCountMap.set(depId, (childCountMap.get(depId) ?? 0) + 1);
    }
  }

  return [...nodes]
    .sort((left, right) => {
      const timeDelta = left.createdAt.localeCompare(right.createdAt);
      if (timeDelta !== 0) return timeDelta;
      return left.id.localeCompare(right.id);
    })
    .map((node) => ({
      node,
      dependsLabels: node.dependsOn
        .map((depId) => nodeMap.get(depId))
        .filter((dep): dep is DeepResearchNode => Boolean(dep))
        .map((dep) => zhLabel(getNodeDisplayLabel(dep.label))),
      childCount: childCountMap.get(node.id) ?? 0,
      createdLabel: formatCreatedAt(node.createdAt),
    }));
}

function formatCreatedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}
