"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { ArtifactViewer } from "./artifact-viewer";
import {
  CheckCircle,
  XCircle,
  RotateCcw,
  GitBranch,
  Square,
  ChevronDown,
  ChevronUp,
  FileText,
  HelpCircle,
  ArrowRight,
} from "lucide-react";
import type {
  CheckpointPackage,
  ConfirmationOutcome,
  DeepResearchArtifact,
  MainBrainAudit,
} from "@/lib/deep-research/types";
import type { UiButtonActionId } from "@/lib/telemetry/actions";

interface CheckpointReviewProps {
  checkpoint: CheckpointPackage;
  artifacts: DeepResearchArtifact[];
  onConfirm: (outcome: ConfirmationOutcome, feedback?: string) => Promise<void>;
}

const ASSESSMENT_BADGE_CLASS: Record<MainBrainAudit["resultAssessment"], string> = {
  good: "border-green-300 text-green-600",
  acceptable: "border-blue-300 text-blue-600",
  concerning: "border-yellow-300 text-yellow-600",
  problematic: "border-red-300 text-red-600",
};

// 界面展示用的中文化映射，不改变后端枚举值本身。
const UI_LABEL_ZH: Record<string, string> = {
  // 审核结论
  good: "良好",
  acceptable: "可接受",
  concerning: "令人担忧",
  problematic: "存在问题",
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
  // 提示词类型
  system: "系统提示",
  task_intake: "任务接收",
  progress_update: "进度更新",
  handoff: "交接",
  escalation: "升级上报",
  completion: "完成",
  // 节点类型
  intake: "需求接收",
  plan: "规划",
  evidence_gather: "证据检索",
  evidence_extract: "证据提取",
  summarize: "摘要整理",
  synthesize: "综合归纳",
  review: "审核",
  audit: "审计",
  resource_request: "资源申请",
  execute: "执行",
  monitor: "监控",
  result_collect: "结果收集",
  result_compare: "结果对比",
  approve: "批准",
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

const ACTION_BUTTONS: Array<{
  outcome: ConfirmationOutcome;
  label: string;
  trackId: UiButtonActionId;
  icon: typeof CheckCircle;
  variant?: "default" | "outline";
  className?: string;
}> = [
  { outcome: "confirmed", label: "继续", trackId: "checkpoint.approve", icon: CheckCircle },
  { outcome: "revision_requested", label: "修改", trackId: "checkpoint.revise", icon: RotateCcw, variant: "outline" },
  { outcome: "branch_requested", label: "创建分支", trackId: "checkpoint.branch", icon: GitBranch, variant: "outline" },
  { outcome: "rejected", label: "拒绝", trackId: "checkpoint.reject", icon: XCircle, variant: "outline", className: "text-red-600" },
  { outcome: "stopped", label: "停止", trackId: "checkpoint.stop", icon: Square, variant: "outline", className: "text-red-600" },
];

function CheckpointCallout({
  icon: Icon,
  label,
  children,
  tone,
}: {
  icon: typeof ArrowRight;
  label: string;
  children: React.ReactNode;
  tone: "blue" | "green" | "emerald" | "slate";
}) {
  const styles = {
    blue: {
      container: "bg-blue-50 dark:bg-blue-950/50",
      icon: "text-blue-600 dark:text-blue-400",
      label: "text-blue-800 dark:text-blue-200",
      body: "text-blue-700 dark:text-blue-300",
    },
    green: {
      container: "bg-green-50 dark:bg-green-950/50",
      icon: "text-green-600 dark:text-green-400",
      label: "text-green-800 dark:text-green-200",
      body: "text-green-700 dark:text-green-300",
    },
    emerald: {
      container: "bg-emerald-50 dark:bg-emerald-950/40",
      icon: "text-emerald-600 dark:text-emerald-400",
      label: "text-emerald-800 dark:text-emerald-200",
      body: "text-emerald-700 dark:text-emerald-300",
    },
    slate: {
      container: "bg-slate-50 dark:bg-slate-900/50",
      icon: "text-slate-600 dark:text-slate-400",
      label: "text-slate-800 dark:text-slate-200",
      body: "text-slate-700 dark:text-slate-300",
    },
  }[tone];

  return (
    <div className={`flex items-start gap-2 rounded p-2 text-xs ${styles.container}`}>
      <Icon className={`mt-0.5 h-3 w-3 shrink-0 ${styles.icon}`} />
      <div>
        <span className={`font-medium ${styles.label}`}>{label}</span>
        <span className={styles.body}>{children}</span>
      </div>
    </div>
  );
}

export function CheckpointReview({ checkpoint, artifacts, onConfirm }: CheckpointReviewProps) {
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [expanded, setExpanded] = useState(true);
  const [showFindings, setShowFindings] = useState(false);
  const isAnswerRequired = checkpoint.interactionMode === "answer_required";

  const relatedArtifacts = artifacts.filter((a) =>
    checkpoint.artifactsToReview.includes(a.id)
  );
  const taskGraphArtifacts = relatedArtifacts.filter((artifact) => artifact.artifactType === "task_graph");
  const evidenceArtifacts = relatedArtifacts.filter((artifact) => artifact.artifactType === "evidence_card");
  const finalReportArtifacts = relatedArtifacts.filter((artifact) => artifact.artifactType === "final_report");
  const otherArtifacts = relatedArtifacts.filter((artifact) => !["evidence_card", "task_graph", "final_report"].includes(artifact.artifactType));

  const handleAction = async (outcome: ConfirmationOutcome) => {
    setSubmitting(true);
    try {
      await onConfirm(outcome, feedback.trim() || undefined);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="border border-amber-300 dark:border-amber-700 rounded-lg bg-amber-50/50 dark:bg-amber-950/30 overflow-hidden">
      {/* Header */}
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full flex items-center gap-2 px-4 py-2.5 text-left hover:bg-amber-100/50 dark:hover:bg-amber-900/30 transition-colors"
      >
        <div className="h-2 w-2 rounded-full bg-amber-500 animate-pulse shrink-0" />
        <span className="text-sm font-semibold flex-1 text-amber-900 dark:text-amber-100">
          {checkpoint.title}
        </span>
        {expanded ? (
          <ChevronUp className="h-4 w-4 text-muted-foreground" />
        ) : (
          <ChevronDown className="h-4 w-4 text-muted-foreground" />
        )}
      </button>

      {expanded && (
        <div className="px-4 pb-4 space-y-3">
          {/* Summary */}
          <div className="text-sm text-foreground leading-relaxed">
            {checkpoint.humanSummary}
          </div>

          {/* Current findings (collapsible) */}
          {checkpoint.currentFindings && (
            <div>
              <button
                onClick={() => setShowFindings(!showFindings)}
                className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              >
                <FileText className="h-3 w-3" />
                当前发现
                {showFindings ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
              </button>
              {showFindings && (
                <div className="mt-1 p-2 bg-background rounded text-xs leading-relaxed max-h-[200px] overflow-auto">
                  {checkpoint.currentFindings}
                </div>
              )}
            </div>
          )}

          {/* Open questions */}
          {checkpoint.openQuestions.length > 0 && (
            <div className="space-y-1">
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <HelpCircle className="h-3 w-3" />
                待确认问题
              </div>
              <ul className="text-xs space-y-0.5 pl-4 list-disc text-muted-foreground">
                {checkpoint.openQuestions.map((q, i) => (
                  <li key={i}>{q}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Researcher Audit */}
          {checkpoint.mainBrainAudit && (
            <div className="p-2 border rounded space-y-2">
              <div className="flex items-center gap-2 text-xs">
                <span className="font-semibold">研究员评估：</span>
                <Badge
                  variant="outline"
                  className={`text-[10px] ${ASSESSMENT_BADGE_CLASS[checkpoint.mainBrainAudit.resultAssessment]}`}
                >
                  {zhLabel(checkpoint.mainBrainAudit.resultAssessment)}
                </Badge>
                {checkpoint.mainBrainAudit.canProceed ? (
                  <Badge variant="outline" className="text-[10px] text-green-600">可以推进</Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] text-red-600">已阻塞</Badge>
                )}
              </div>
              <div className="text-xs text-muted-foreground">{checkpoint.mainBrainAudit.whatWasCompleted}</div>
              {checkpoint.mainBrainAudit.issuesAndRisks.length > 0 && (
                <div className="text-xs p-1.5 bg-yellow-50 dark:bg-yellow-950/50 rounded">
                  <span className="font-medium text-yellow-800 dark:text-yellow-200">问题： </span>
                  {checkpoint.mainBrainAudit.issuesAndRisks.join("; ")}
                </div>
              )}
            </div>
          )}

          {/* Literature / Reviewer / Execution context */}
          {checkpoint.literatureRoundInfo && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" className="text-[10px]">
                文献轮次 {checkpoint.literatureRoundInfo.roundNumber}
              </Badge>
              <span>
                共 {checkpoint.literatureRoundInfo.papersCollected} 篇文献，来自 {checkpoint.literatureRoundInfo.retrievalTaskCount} 个检索任务
              </span>
              <Badge variant="outline" className="text-[10px] text-green-600 border-green-300">
                {checkpoint.literatureRoundInfo.successfulTaskCount} 个含证据
              </Badge>
              {checkpoint.literatureRoundInfo.emptyTaskCount > 0 && (
                <Badge variant="outline" className="text-[10px] text-orange-600 border-orange-300">
                  {checkpoint.literatureRoundInfo.emptyTaskCount} 个为空
                </Badge>
              )}
              {checkpoint.literatureRoundInfo.failedTaskCount > 0 && (
                <Badge variant="outline" className="text-[10px] text-red-600 border-red-300">
                  {checkpoint.literatureRoundInfo.failedTaskCount} 个失败
                </Badge>
              )}
            </div>
          )}

          {checkpoint.reviewInfo && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" className="text-[10px]">
                审核结论：{checkpoint.reviewInfo.combinedVerdict}
              </Badge>
              <span>置信度：{((checkpoint.reviewInfo.combinedConfidence) * 100).toFixed(0)}%</span>
              {checkpoint.reviewInfo.needsMoreLiterature && (
                <Badge variant="outline" className="text-[10px] text-amber-600">需要更多文献</Badge>
              )}
            </div>
          )}

          {checkpoint.executionInfo && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" className="text-[10px]">
                执行进度：{checkpoint.executionInfo.stepsCompleted}/{checkpoint.executionInfo.stepsTotal}
              </Badge>
              <span>{checkpoint.executionInfo.currentStatus}</span>
            </div>
          )}

          {/* "Continue will do" — mandatory per spec */}
          {(checkpoint.transitionAction?.description || checkpoint.continueWillDo || checkpoint.mainBrainAudit?.continueWillDo) && (
            <CheckpointCallout
              icon={ArrowRight}
              label={isAnswerRequired ? "回复后的下一步： " : "继续后将： "}
              tone="blue"
            >
              {checkpoint.transitionAction?.description || checkpoint.continueWillDo || checkpoint.mainBrainAudit?.continueWillDo}
            </CheckpointCallout>
          )}

          {/* Recommended action */}
          <CheckpointCallout icon={ArrowRight} label="下一步： " tone="green">
            {checkpoint.recommendedNextAction}
          </CheckpointCallout>

          {checkpoint.recommendedWorker && (
            <CheckpointCallout icon={ArrowRight} label="下一步负责人： " tone="emerald">
              {zhLabel(checkpoint.recommendedWorker.roleName)} ({zhLabel(checkpoint.recommendedWorker.nodeType)}) - {checkpoint.recommendedWorker.label}
            </CheckpointCallout>
          )}

          {checkpoint.promptUsed && (
            <CheckpointCallout icon={FileText} label="使用的提示词： " tone="slate">
              <>
                {checkpoint.promptUsed.title}
                <div className="mt-1 text-muted-foreground">
                  {zhLabel(checkpoint.promptUsed.kind)} - {checkpoint.promptUsed.objective}
                </div>
              </>
            </CheckpointCallout>
          )}

          {/* Alternative actions */}
          {checkpoint.alternativeNextActions.length > 0 && (
            <div className="text-xs text-muted-foreground">
              <span className="font-medium">备选方案： </span>
              {checkpoint.alternativeNextActions.join(" · ")}
            </div>
          )}

          {evidenceArtifacts.length > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                证据卡片
              </div>
              <div className="space-y-3">
                {evidenceArtifacts.map((artifact) => (
                  <div key={artifact.id} className="rounded-lg border bg-background p-3">
                    <ArtifactViewer
                      artifact={artifact}
                      disableScroll
                      evidenceExcerptLimit={Number.POSITIVE_INFINITY}
                    />
                  </div>
                ))}
              </div>
            </div>
          )}

          {taskGraphArtifacts.length > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                计划的工作节点负载
              </div>
              <div className="space-y-3">
                {taskGraphArtifacts.map((artifact) => (
                  <div key={artifact.id} className="rounded-lg border bg-background p-3">
                    <ArtifactViewer artifact={artifact} disableScroll />
                  </div>
                ))}
              </div>
            </div>
          )}

          {finalReportArtifacts.length > 0 && (
            <div className="space-y-3">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                最终报告草稿
              </div>
              <div className="space-y-3">
                {finalReportArtifacts.map((artifact) => (
                  <div key={artifact.id} className="rounded-lg border bg-background p-3">
                    <ArtifactViewer artifact={artifact} disableScroll />
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Related artifacts */}
          {otherArtifacts.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {otherArtifacts.map((a) => (
                <Badge key={a.id} variant="secondary" className="text-[10px]">
                  {zhLabel(a.artifactType)}：{a.title}
                </Badge>
              ))}
            </div>
          )}

          {isAnswerRequired ? (
            <div className="rounded border border-amber-300 bg-amber-100/60 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-100">
              此检查点正在等待你在对话中回复。回答下方的澄清问题后，研究员将自动继续。
            </div>
          ) : (
            <>
              <Textarea
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                placeholder="可选：填写反馈、指示或修正意见…"
                className="text-sm min-h-[60px] max-h-[120px] resize-none bg-background"
                rows={2}
              />

              <div className="flex flex-wrap gap-2">
                {ACTION_BUTTONS.map(({ outcome, label, trackId, icon: Icon, variant, className }) => (
                  <Button
                    key={outcome}
                    size="sm"
                    variant={variant}
                    className={`h-7 gap-1.5 px-3 text-xs ${className ?? ""}`.trim()}
                    data-track-id={trackId}
                    data-track-zone="deep_research"
                    data-track-target-id={checkpoint.checkpointId}
                    onClick={() => handleAction(outcome)}
                    disabled={submitting}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </Button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
