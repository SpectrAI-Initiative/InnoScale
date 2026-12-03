import { Badge } from "@/components/ui/badge";
import {
  ArtifactCard,
  ArtifactNotice,
  MarkdownDisplay,
  SectionList,
} from "../artifact-renderer-primitives";

// 界面展示用的中文化映射，不改变产物数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
  planning: "规划中",
  evidence_gathering: "证据收集中",
  execution: "执行中",
  synthesis: "综合中",
  completed: "已完成",
  checkpoint: "检查点",
  memory: "记忆",
  claim: "论断",
  gap: "缺口",
  decision: "决策",
  requirement: "需求",
  constraint: "约束",
  hypothesis: "假设",
  finding: "发现",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

export function MemoryProfileDisplay({ data }: { data: Record<string, unknown> }) {
  const activeRequirements = Array.isArray(data.activeRequirements) ? data.activeRequirements as string[] : [];
  const activeConstraints = Array.isArray(data.activeConstraints) ? data.activeConstraints as string[] : [];
  const openQuestions = Array.isArray(data.openQuestions) ? data.openQuestions as string[] : [];
  const activeHypotheses = Array.isArray(data.activeHypotheses) ? data.activeHypotheses as string[] : [];
  const keyDecisions = Array.isArray(data.keyDecisions) ? data.keyDecisions as string[] : [];

  return (
    <div className="space-y-3">
      <ArtifactCard className="space-y-2">
        <div className="text-sm font-medium">{String(data.objective ?? "未记录目标")}</div>
        <div className="flex flex-wrap gap-2">
          {typeof data.currentPhase === "string" && (
            <Badge variant="outline" className="text-[10px]">
              {zhLabel(String(data.currentPhase))}
            </Badge>
          )}
          {typeof data.latestCheckpointTitle === "string" && data.latestCheckpointTitle && (
            <Badge variant="secondary" className="text-[10px]">
              {String(data.latestCheckpointTitle)}
            </Badge>
          )}
        </div>
        {typeof data.latestRecommendedNextAction === "string" && data.latestRecommendedNextAction && (
          <ArtifactNotice tone="green" title="最新下一步">
            {String(data.latestRecommendedNextAction)}
          </ArtifactNotice>
        )}
        {typeof data.latestPlanSummary === "string" && data.latestPlanSummary && (
          <div className="text-xs text-muted-foreground">{String(data.latestPlanSummary)}</div>
        )}
      </ArtifactCard>

      <SectionList title="当前需求" items={activeRequirements} />
      <SectionList title="当前约束" items={activeConstraints} />
      <SectionList title="待确认问题" items={openQuestions} />
      <SectionList title="当前假设" items={activeHypotheses} />
      <SectionList title="关键决策" items={keyDecisions} />
    </div>
  );
}

export function MemorySnapshotDisplay({ data }: { data: Record<string, unknown> }) {
  const acceptedFacts = Array.isArray(data.acceptedFacts) ? data.acceptedFacts as string[] : [];
  const contestedFacts = Array.isArray(data.contestedFacts) ? data.contestedFacts as string[] : [];
  const unresolvedGaps = Array.isArray(data.unresolvedGaps) ? data.unresolvedGaps as string[] : [];
  const focusAreas = Array.isArray(data.focusAreas) ? data.focusAreas as string[] : [];

  return (
    <div className="space-y-3">
      <ArtifactCard className="space-y-2">
        <div className="text-sm font-medium">{String(data.title ?? "记忆快照")}</div>
        {typeof data.summary === "string" && data.summary && (
          <div className="text-sm leading-relaxed">{String(data.summary)}</div>
        )}
        {typeof data.nextStep === "string" && data.nextStep && (
          <ArtifactNotice title="下一步" tone="blue">
            {String(data.nextStep)}
          </ArtifactNotice>
        )}
        {focusAreas.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {focusAreas.map((focusArea, index) => (
              <Badge key={`${focusArea}-${index}`} variant="outline" className="text-[10px]">
                {focusArea}
              </Badge>
            ))}
          </div>
        )}
      </ArtifactCard>

      <SectionList title="已确认事实" items={acceptedFacts} />
      <SectionList title="有争议事实" items={contestedFacts} />
      <SectionList title="未解决的缺口" items={unresolvedGaps} />
    </div>
  );
}

export function MemoryIndexDisplay({ data }: { data: Record<string, unknown> }) {
  const items = Array.isArray(data.items) ? data.items as Array<Record<string, unknown>> : [];
  const sourceOfTruth = typeof data.sourceOfTruth === "string" ? data.sourceOfTruth : "";

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {typeof data.itemCount === "number" && (
          <Badge variant="outline" className="text-[10px]">
            {Number(data.itemCount)} 项
          </Badge>
        )}
        {Boolean(data.stats && typeof data.stats === "object") && (
          <span>{JSON.stringify(data.stats)}</span>
        )}
        {sourceOfTruth && (
          <span>权威来源：{sourceOfTruth}</span>
        )}
      </div>

      <div className="space-y-2">
        {items.map((item, index) => (
          <ArtifactCard key={String(item.id ?? index)} className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="text-sm font-medium">{String(item.title ?? "未命名记忆")}</div>
              {typeof item.kind === "string" && (
                <Badge variant="secondary" className="text-[10px]">
                  {zhLabel(String(item.kind))}
                </Badge>
              )}
              {typeof item.category === "string" && (
                <Badge variant="outline" className="text-[10px]">
                  {zhLabel(String(item.category))}
                </Badge>
              )}
            </div>
            <div className="text-xs text-muted-foreground leading-relaxed">
              {String(item.summary ?? "")}
            </div>
            {Array.isArray(item.anchors) && (item.anchors as Array<Record<string, unknown>>).length > 0 && (
              <div className="text-[11px] text-muted-foreground">
                锚点：{(item.anchors as Array<Record<string, unknown>>).slice(0, 2).map((anchor) => {
                  const parts: string[] = [];
                  if (typeof anchor.artifactType === "string") parts.push(String(anchor.artifactType));
                  if (typeof anchor.artifactId === "string") parts.push(String(anchor.artifactId));
                  if (typeof anchor.messageId === "string") parts.push(`message:${String(anchor.messageId)}`);
                  if (typeof anchor.sourceIndex === "number") parts.push(`source#${Number(anchor.sourceIndex) + 1}`);
                  if (typeof anchor.excerptIndex === "number") parts.push(`excerpt#${Number(anchor.excerptIndex) + 1}`);
                  if (typeof anchor.claimId === "string") parts.push(`claim:${String(anchor.claimId)}`);
                  if (typeof anchor.gapIndex === "number") parts.push(`gap#${Number(anchor.gapIndex) + 1}`);
                  if (typeof anchor.field === "string") parts.push(String(anchor.field));
                  return parts.join(" / ");
                }).filter(Boolean).join(" | ")}
              </div>
            )}
            <div className="flex flex-wrap gap-1.5">
              {Array.isArray(item.tags) && (item.tags as string[]).slice(0, 6).map((tag, tagIndex) => (
                <Badge key={`${tag}-${tagIndex}`} variant="outline" className="text-[10px]">
                  {tag}
                </Badge>
              ))}
            </div>
          </ArtifactCard>
        ))}
      </div>
    </div>
  );
}

export function FinalReportMarkdownDisplay({ content }: { content: Record<string, unknown> }) {
  const text = content.text as string
    || content.report as string
    || content.messageToUser as string
    || content.content as string
    || JSON.stringify(content, null, 2);
  return <MarkdownDisplay text={text} />;
}
