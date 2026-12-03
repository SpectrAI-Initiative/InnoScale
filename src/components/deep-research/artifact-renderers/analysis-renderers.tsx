import { Badge } from "@/components/ui/badge";
import {
  ArtifactCard,
  ArtifactNotice,
  ArtifactSection,
} from "../artifact-renderer-primitives";

// 界面展示用的中文化映射，不改变产物数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
  approve: "通过",
  revise: "修改",
  reject: "拒绝",
  success: "成功",
  failure: "失败",
  partial: "部分成功",
  good: "良好",
  acceptable: "可接受",
  concerning: "令人担忧",
  problematic: "存在问题",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

export function ReviewerPacketDisplay({ data }: { data: Record<string, unknown> }) {
  const verdict = data.verdict as string;
  const verdictColors: Record<string, string> = {
    approve: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    revise: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
    reject: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge className={verdictColors[verdict] || ""}>
          {zhLabel(verdict)}
        </Badge>
        <span className="text-xs text-muted-foreground">
          置信度：{((data.confidence as number) * 100).toFixed(0)}%
        </span>
      </div>
      <div className="text-sm">{data.critique as string}</div>
      {Array.isArray(data.suggestions) && data.suggestions.length > 0 && (
        <div>
          <div className="text-xs font-medium text-muted-foreground mb-1">建议</div>
          <ul className="list-disc list-inside text-sm space-y-0.5">
            {(data.suggestions as string[]).map((suggestion, index) => (
              <li key={index}>{suggestion}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function ExecutionPlanDisplay({ data }: { data: Record<string, unknown> }) {
  const steps = Array.isArray(data.steps) ? data.steps : [];
  return (
    <div className="space-y-2">
      {steps.map((step: Record<string, unknown>, index: number) => (
        <div key={index} className="flex items-start gap-2 text-sm p-2 border rounded">
          <span className="font-mono text-xs bg-muted px-1.5 py-0.5 rounded shrink-0">
            {index + 1}
          </span>
          <div className="flex-1">
            <div className="font-medium">{String(step.label || step.description || "")}</div>
            {step.requiresApproval ? (
              <Badge variant="outline" className="text-[10px] mt-1">需要批准</Badge>
            ) : null}
          </div>
        </div>
      ))}
      {steps.length === 0 && (
        <pre className="text-xs bg-muted p-3 rounded overflow-auto">{JSON.stringify(data, null, 2)}</pre>
      )}
    </div>
  );
}

export function StepResultDisplay({ data }: { data: Record<string, unknown> }) {
  const statusColors: Record<string, string> = {
    success: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    failure: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
    partial: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
  };

  return (
    <div className="space-y-2">
      <Badge className={statusColors[data.status as string] || ""}>
        {zhLabel(data.status as string)}
      </Badge>
      {Array.isArray(data.observations) && (
        <ul className="list-disc list-inside text-sm space-y-0.5">
          {(data.observations as string[]).map((observation, index) => (
            <li key={index}>{observation}</li>
          ))}
        </ul>
      )}
      {data.outputs != null && (
        <pre className="text-xs bg-muted p-2 rounded overflow-auto">
          {JSON.stringify(data.outputs, null, 2)}
        </pre>
      )}
    </div>
  );
}

export function ReviewAssessmentDisplay({ data }: { data: Record<string, unknown> }) {
  const verdict = data.combinedVerdict as string;
  const reviewerSummary = (data.reviewerSummary as string) || "";
  const reviewHighlights = Array.isArray(data.reviewHighlights)
    ? data.reviewHighlights as string[]
    : [];
  const openIssues = Array.isArray(data.openIssues)
    ? data.openIssues as string[]
    : [];
  const verdictColors: Record<string, string> = {
    approve: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    revise: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
    reject: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge className={verdictColors[verdict] || ""}>
          {zhLabel(verdict)}
        </Badge>
        <span className="text-xs text-muted-foreground">
          审核置信度：{((data.combinedConfidence as number) * 100).toFixed(0)}%
        </span>
      </div>

      {reviewerSummary && (
        <ArtifactNotice title="结果与证据分析师" tone="blue">
          {reviewerSummary}
        </ArtifactNotice>
      )}

      {reviewHighlights.length > 0 && (
        <div className="text-xs">
          <div className="mb-1 font-medium text-green-700 dark:text-green-300">审核亮点</div>
          <ul className="list-disc list-inside text-xs space-y-0.5">
            {reviewHighlights.map((item, index) => <li key={index}>{item}</li>)}
          </ul>
        </div>
      )}

      {openIssues.length > 0 && (
        <div>
          <div className="text-xs font-medium text-red-700 dark:text-red-300 mb-1">待处理问题</div>
          <ul className="list-disc list-inside text-xs space-y-0.5">
            {openIssues.map((item, index) => <li key={index}>{item}</li>)}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {Boolean(data.needsMoreLiterature) && (
          <Badge variant="outline" className="text-[10px] text-amber-600">需要更多文献</Badge>
        )}
        {Boolean(data.needsExperimentalValidation) && (
          <Badge variant="outline" className="text-[10px] text-purple-600">需要实验验证</Badge>
        )}
      </div>
    </div>
  );
}

export function MainBrainAuditDisplay({ data }: { data: Record<string, unknown> }) {
  const assessment = data.resultAssessment as string;
  const assessmentColors: Record<string, string> = {
    good: "bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200",
    acceptable: "bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200",
    concerning: "bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200",
    problematic: "bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200",
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge className={assessmentColors[assessment] || ""}>
          {zhLabel(assessment)}
        </Badge>
        {Boolean(data.canProceed) ? (
          <Badge variant="outline" className="text-[10px] text-green-600">可以推进</Badge>
        ) : (
          <Badge variant="outline" className="text-[10px] text-red-600">无法推进</Badge>
        )}
      </div>

      <div className="text-sm">{data.whatWasCompleted as string}</div>

      {Array.isArray(data.issuesAndRisks) && data.issuesAndRisks.length > 0 && (
        <ArtifactNotice title="问题与风险" tone="yellow">
          <ul className="list-disc list-inside space-y-0.5">
            {(data.issuesAndRisks as string[]).map((risk, index) => <li key={index}>{risk}</li>)}
          </ul>
        </ArtifactNotice>
      )}

      {typeof data.continueWillDo === "string" && data.continueWillDo && (
        <ArtifactNotice tone="green">
          <span className="font-medium">继续后将： </span>
          <span>{data.continueWillDo}</span>
        </ArtifactNotice>
      )}

      {Array.isArray(data.alternativeActions) && data.alternativeActions.length > 0 && (
        <div className="text-xs space-y-1">
          <div className="font-medium text-muted-foreground">备选方案</div>
          {(data.alternativeActions as Array<{ label: string; description: string }>).map((alternative, index) => (
            <div key={index} className="p-1.5 bg-muted rounded">
              <span className="font-medium">{alternative.label}:</span> {alternative.description}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ValidationPlanDisplay({ data }: { data: Record<string, unknown> }) {
  const steps = Array.isArray(data.steps) ? data.steps : [];
  return (
    <div className="space-y-3">
      {typeof data.objective === "string" && data.objective && (
        <div className="text-sm"><span className="font-medium">目标：</span> {data.objective}</div>
      )}
      {typeof data.hypothesis === "string" && data.hypothesis && (
        <div className="text-sm"><span className="font-medium">假设：</span> {data.hypothesis}</div>
      )}
      {steps.length > 0 && (
        <ArtifactSection title="步骤">
          {steps.map((step: Record<string, unknown>, index: number) => (
            <ArtifactCard key={index} className="flex items-start gap-2 p-2 text-xs">
              <span className="font-mono bg-muted px-1.5 py-0.5 rounded shrink-0">{Number(step.stepNumber) || index + 1}</span>
              <div className="flex-1">
                <div className="font-medium">{String(step.description || "")}</div>
                {typeof step.command === "string" && step.command && <code className="text-[10px] text-muted-foreground">{step.command}</code>}
                {Boolean(step.requiresApproval) && <Badge variant="outline" className="text-[10px] mt-1">需要批准</Badge>}
              </div>
            </ArtifactCard>
          ))}
        </ArtifactSection>
      )}
      {Array.isArray(data.successCriteria) && data.successCriteria.length > 0 && (
        <div className="text-xs">
          <div className="font-medium text-green-700 dark:text-green-300 mb-1">成功标准</div>
          <ul className="list-disc list-inside space-y-0.5">
            {(data.successCriteria as string[]).map((criterion, index) => <li key={index}>{criterion}</li>)}
          </ul>
        </div>
      )}
    </div>
  );
}

export function ExecutionManifestDisplay({ data }: { data: Record<string, unknown> }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Badge variant="outline" className="text-[10px]">{String(data.launcherType)}</Badge>
        {typeof data.purpose === "string" && data.purpose && <span className="text-xs text-muted-foreground">{data.purpose}</span>}
      </div>
      <div className="grid grid-cols-3 gap-2 text-xs">
        {data.gpu != null && <div><span className="text-muted-foreground">GPU：</span> {String(data.gpu)}</div>}
        {data.memoryMb != null && <div><span className="text-muted-foreground">内存：</span> {String(data.memoryMb)}MB</div>}
        {data.cpu != null && <div><span className="text-muted-foreground">CPU：</span> {String(data.cpu)}</div>}
      </div>
      {typeof data.command === "string" && data.command && (
        <pre className="text-xs bg-muted p-2 rounded overflow-auto">{data.command}</pre>
      )}
      {typeof data.chargedGroup === "string" && data.chargedGroup && (
        <div className="text-[10px] text-muted-foreground">计费归属：{data.chargedGroup}</div>
      )}
    </div>
  );
}
