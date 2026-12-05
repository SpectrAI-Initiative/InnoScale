"use client";

import type { DeepResearchArtifact } from "@/lib/deep-research/types";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { getNodeDisplayLabel } from "@/lib/deep-research/role-registry";
import {
  getMarkdownArtifactText,
  resolveArtifactRendererKind,
} from "./artifact-renderer-registry";
import { MarkdownDisplay } from "./artifact-renderer-primitives";
import {
  CheckpointDisplay,
  CollaborationPacketDisplay,
  KeyValueDisplay,
  ProtocolGraphDisplay,
  RoleSpecificationDisplay,
  TaskBoardDisplay,
  TaskGraphDisplay,
} from "./artifact-renderers/workflow-renderers";
import {
  EvidenceCardDisplay,
  StructuredSummaryDisplay,
} from "./artifact-renderers/evidence-renderers";
import {
  ExecutionManifestDisplay,
  ExecutionPlanDisplay,
  MainBrainAuditDisplay,
  ReviewAssessmentDisplay,
  ReviewerPacketDisplay,
  StepResultDisplay,
  ValidationPlanDisplay,
} from "./artifact-renderers/analysis-renderers";
import {
  FinalReportMarkdownDisplay,
  MemoryIndexDisplay,
  MemoryProfileDisplay,
  MemorySnapshotDisplay,
} from "./artifact-renderers/memory-renderers";

interface ArtifactViewerProps {
  artifact: DeepResearchArtifact;
  disableScroll?: boolean;
  evidenceExcerptLimit?: number;
}

// 产物类型仅在此处做展示层中文化，数据本身的枚举值保持不变。
const ARTIFACT_TYPE_ZH: Record<string, string> = {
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

export function ArtifactViewer({
  artifact,
  disableScroll = false,
  evidenceExcerptLimit = 5,
}: ArtifactViewerProps) {
  const renderedContent = renderArtifactContent(artifact.artifactType, artifact.content, {
    evidenceExcerptLimit,
  });

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h4 className="text-sm font-semibold flex-1">{getNodeDisplayLabel(artifact.title)}</h4>
        <Badge variant="outline" className="text-[10px]">
          {ARTIFACT_TYPE_ZH[artifact.artifactType] ?? artifact.artifactType}
        </Badge>
        <Badge variant="secondary" className="text-[10px]">
          v{artifact.version}
        </Badge>
      </div>

      {disableScroll ? (
        renderedContent
      ) : (
        <ScrollArea className="max-h-[600px]">
          {renderedContent}
        </ScrollArea>
      )}
    </div>
  );
}

function renderArtifactContent(
  type: string,
  content: Record<string, unknown>,
  options?: { evidenceExcerptLimit?: number },
) {
  switch (resolveArtifactRendererKind(type, content)) {
    case "task_board":
      return <TaskBoardDisplay data={content} />;
    case "collaboration_packet":
      return <CollaborationPacketDisplay data={content} />;
    case "role_specification":
      return <RoleSpecificationDisplay data={content} />;
    case "protocol_graph":
      return <ProtocolGraphDisplay data={content} />;
    case "research_brief":
      return <KeyValueDisplay data={content} />;
    case "evidence_card":
      return <EvidenceCardDisplay data={content} excerptLimit={options?.evidenceExcerptLimit ?? 5} />;
    case "structured_summary":
      return <StructuredSummaryDisplay data={content} />;
    case "reviewer_packet":
      return <ReviewerPacketDisplay data={content} />;
    case "review_assessment":
      return <ReviewAssessmentDisplay data={content} />;
    case "main_brain_audit":
      return <MainBrainAuditDisplay data={content} />;
    case "provisional_conclusion":
      return <KeyValueDisplay data={content} />;
    case "validation_plan":
      return <ValidationPlanDisplay data={content} />;
    case "execution_manifest":
      return <ExecutionManifestDisplay data={content} />;
    case "execution_plan":
      return <ExecutionPlanDisplay data={content} />;
    case "step_result":
      return <StepResultDisplay data={content} />;
    case "memory_profile":
      return <MemoryProfileDisplay data={content} />;
    case "memory_snapshot":
      return <MemorySnapshotDisplay data={content} />;
    case "memory_index":
      return <MemoryIndexDisplay data={content} />;
    case "final_report":
      return <FinalReportMarkdownDisplay content={content} />;
    case "task_graph":
      return <TaskGraphDisplay data={content} />;
    case "checkpoint":
      return <CheckpointDisplay data={content} />;
    default:
      return (
        <MarkdownDisplay text={typeof getMarkdownArtifactText(content) === "string"
          ? getMarkdownArtifactText(content)
          : JSON.stringify(content, null, 2)}
        />
      );
  }
}
