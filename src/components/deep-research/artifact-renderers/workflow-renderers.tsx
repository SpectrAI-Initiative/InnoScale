import type { NodeDispatchPreview } from "@/lib/deep-research/node-spec-templates";
import { Badge } from "@/components/ui/badge";
import {
  ArtifactCard,
  ArtifactNotice,
  ArtifactSection,
  SectionList,
} from "../artifact-renderer-primitives";

// 界面展示用的中文化映射，不改变产物数据里的枚举字面量。
const UI_LABEL_ZH: Record<string, string> = {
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
  // 角色分工
  "End-to-end research coordination": "端到端研究协调",
  "Literature assistance": "文献支持",
  "Experiment architecture design": "实验架构设计",
  "Research code implementation": "研究代码实现",
  "Experiment execution": "实验执行",
  "Result analysis": "结果分析",
  "Achievement reuse": "成果复用",
  // 提示词/技能/协作类型
  system: "系统提示",
  task_intake: "任务接收",
  progress_update: "进度更新",
  handoff: "交接",
  escalation: "升级上报",
  completion: "完成",
  literature_analysis: "文献分析",
  experiment_design: "实验设计",
  code_implementation: "代码实现",
  experiment_execution: "实验执行",
  artifact_packaging: "产物封装",
  coordination: "协调",
  delegation: "委派",
  review: "审核",
  feedback: "反馈",
  reuse: "复用",
  // 节点状态（任务分派）
  pending: "待处理",
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  skipped: "已跳过",
  awaiting_approval: "等待批准",
  awaiting_user_confirmation: "等待确认",
  superseded: "已被取代",
  // 节点类型 / 产物类型
  intake: "需求接收",
  plan: "规划",
  evidence_gather: "证据检索",
  evidence_extract: "证据提取",
  summarize: "摘要整理",
  synthesize: "综合归纳",
  audit: "审计",
  validation_plan: "验证计划",
  resource_request: "资源申请",
  execute: "执行",
  monitor: "监控",
  result_collect: "结果收集",
  result_compare: "结果对比",
  approve: "批准",
  final_report: "最终报告",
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
  // 通用字段名（KeyValueDisplay 中的英文键）
  objective: "目标",
  title: "标题",
  description: "描述",
  status: "状态",
  result: "结果",
  notes: "备注",
  summary: "摘要",
  evidence: "证据",
  conclusion: "结论",
  question: "问题",
  answer: "回答",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

export function RoleSpecificationDisplay({ data }: { data: Record<string, unknown> }) {
  const prompts = Array.isArray(data.prompts) ? data.prompts as Array<Record<string, unknown>> : [];
  const skills = Array.isArray(data.skills) ? data.skills as Array<Record<string, unknown>> : [];
  const collaborations = Array.isArray(data.collaborations) ? data.collaborations as Array<Record<string, unknown>> : [];
  const responsibilities = Array.isArray(data.coreResponsibilities) ? data.coreResponsibilities as string[] : [];
  const standards = Array.isArray(data.performanceStandards) ? data.performanceStandards as string[] : [];

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="text-sm font-semibold">{zhLabel(String(data.roleName))}</div>
        <div className="text-xs text-muted-foreground">{zhLabel(String(data.workflowSegment))}</div>
        <p className="text-sm leading-relaxed">{String(data.corePositioning ?? "")}</p>
      </div>

      <SectionList title="核心职责" items={responsibilities} />
      <SectionList title="绩效标准" items={standards} />

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">提示词</div>
        <div className="space-y-2">
          {prompts.map((item, index) => (
            <div key={index} className="rounded border p-3 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{String(item.title ?? "")}</span>
                <Badge variant="outline" className="text-[10px]">{zhLabel(String(item.kind ?? ""))}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{String(item.objective ?? "")}</p>
              <SectionList title="必需章节" items={Array.isArray(item.requiredSections) ? item.requiredSections as string[] : []} compact />
              <SectionList title="约束条件" items={Array.isArray(item.constraints) ? item.constraints as string[] : []} compact />
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">技能</div>
        <div className="space-y-2">
          {skills.map((item, index) => (
            <div key={index} className="rounded border p-3 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{String(item.name ?? "")}</span>
                <Badge variant="secondary" className="text-[10px]">{zhLabel(String(item.kind ?? ""))}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{String(item.purpose ?? "")}</p>
              <SectionList title="输入" items={Array.isArray(item.inputs) ? item.inputs as string[] : []} compact />
              <SectionList title="输出" items={Array.isArray(item.outputs) ? item.outputs as string[] : []} compact />
              <SectionList title="质量检查" items={Array.isArray(item.qualityChecks) ? item.qualityChecks as string[] : []} compact />
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">协作</div>
        <div className="space-y-2">
          {collaborations.map((item, index) => (
            <div key={index} className="rounded border p-3 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{zhLabel(String(item.partnerRoleId ?? ""))}</span>
                <Badge variant="outline" className="text-[10px]">{zhLabel(String(item.collaborationType ?? ""))}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{String(item.trigger ?? "")}</p>
              <SectionList title="负载" items={Array.isArray(item.payload) ? item.payload as string[] : []} compact />
              <SectionList title="预期响应" items={Array.isArray(item.expectedResponse) ? item.expectedResponse as string[] : []} compact />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function TaskBoardDisplay({ data }: { data: Record<string, unknown> }) {
  const assignments = Array.isArray(data.assignments) ? data.assignments as Array<Record<string, unknown>> : [];
  const milestones = Array.isArray(data.milestones) ? data.milestones as string[] : [];
  const completionCriteria = Array.isArray(data.completionCriteria) ? data.completionCriteria as string[] : [];

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="text-sm font-semibold">研究协调任务看板</div>
        <p className="text-sm leading-relaxed">{String(data.objective ?? "")}</p>
        <div className="text-xs text-muted-foreground">协调角色：{zhLabel(String(data.coordinatorRoleId ?? ""))}</div>
      </div>

      <SectionList title="里程碑" items={milestones} />
      <SectionList title="完成标准" items={completionCriteria} />

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">任务分派</div>
        <div className="space-y-2">
          {assignments.map((assignment, index) => (
            <div key={index} className="rounded border p-3 space-y-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{zhLabel(String(assignment.roleName ?? ""))}</span>
                <Badge variant="outline" className="text-[10px]">{zhLabel(String(assignment.status ?? ""))}</Badge>
              </div>
              <div className="text-xs text-muted-foreground">{zhLabel(String(assignment.workflowSegment ?? ""))}</div>
              <p className="text-xs">{String(assignment.objective ?? "")}</p>
              <SectionList title="交付物" items={Array.isArray(assignment.deliverables) ? assignment.deliverables as string[] : []} compact />
              <SectionList title="依赖项" items={Array.isArray(assignment.dependencies) ? assignment.dependencies as string[] : []} compact />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function CollaborationPacketDisplay({ data }: { data: Record<string, unknown> }) {
  const packet = (data.packet && typeof data.packet === "object" ? data.packet as Record<string, unknown> : null);
  const prompts = Array.isArray(data.roleResponseContract) ? data.roleResponseContract as Array<Record<string, unknown>> : [];
  const skills = Array.isArray(data.roleSkills) ? data.roleSkills as Array<Record<string, unknown>> : [];

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <div className="text-sm font-semibold">{zhLabel(String(data.roleName ?? ""))}协作数据包</div>
        <div className="text-xs text-muted-foreground">{zhLabel(String(data.workflowSegment ?? ""))}</div>
      </div>

      {packet && (
        <div className="rounded border p-3 space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="outline" className="text-[10px]">{zhLabel(String(packet.type ?? ""))}</Badge>
            <span className="text-xs text-muted-foreground">
              {zhLabel(String(packet.fromRoleId ?? ""))} -&gt; {zhLabel(String(packet.toRoleId ?? ""))}
            </span>
          </div>
          <p className="text-sm">{String(packet.goal ?? "")}</p>
          <SectionList title="负载" items={Array.isArray(packet.payload) ? packet.payload as string[] : []} compact />
          <SectionList title="预期响应" items={Array.isArray(packet.expectedResponse) ? packet.expectedResponse as string[] : []} compact />
        </div>
      )}

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">响应契约</div>
        <div className="space-y-2">
          {prompts.map((item, index) => (
            <div key={index} className="rounded border p-3 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{String(item.title ?? "")}</span>
                <Badge variant="outline" className="text-[10px]">{zhLabel(String(item.kind ?? ""))}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{String(item.objective ?? "")}</p>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">可用技能</div>
        <div className="space-y-2">
          {skills.map((item, index) => (
            <div key={index} className="rounded border p-3 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-medium">{String(item.name ?? "")}</span>
                <Badge variant="secondary" className="text-[10px]">{zhLabel(String(item.kind ?? ""))}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{String(item.purpose ?? "")}</p>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function ProtocolGraphDisplay({ data }: { data: Record<string, unknown> }) {
  const roles = Array.isArray(data.roles) ? data.roles as Array<Record<string, unknown>> : [];
  const protocols = Array.isArray(data.protocols) ? data.protocols as Array<Record<string, unknown>> : [];

  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">角色</div>
        <div className="grid gap-2 md:grid-cols-2">
          {roles.map((role, index) => (
            <div key={index} className="rounded border p-3">
              <div className="text-sm font-medium">{zhLabel(String(role.roleName ?? ""))}</div>
              <div className="text-xs text-muted-foreground">{zhLabel(String(role.workflowSegment ?? ""))}</div>
            </div>
          ))}
        </div>
      </div>

      <div className="space-y-2">
        <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">通信协议</div>
        <div className="space-y-2">
          {protocols.map((protocol, index) => (
            <div key={index} className="rounded border p-3 space-y-1.5">
              <div className="text-sm font-medium">{String(protocol.id ?? "")}</div>
              <div className="text-xs text-muted-foreground">
                {zhLabel(String(protocol.fromRoleId ?? ""))} -&gt; {zhLabel(String(protocol.toRoleId ?? ""))}
              </div>
              <p className="text-xs">{String(protocol.goal ?? "")}</p>
              <SectionList title="必需负载" items={Array.isArray(protocol.requiredPayload) ? protocol.requiredPayload as string[] : []} compact />
              <SectionList title="响应契约" items={Array.isArray(protocol.responseContract) ? protocol.responseContract as string[] : []} compact />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export function KeyValueDisplay({ data }: { data: Record<string, unknown> }) {
  return (
    <div className="space-y-2">
      {Object.entries(data).map(([key, value]) => (
        <div key={key} className="text-sm">
          <span className="font-medium text-muted-foreground capitalize">
            {zhLabel(key)}:
          </span>{" "}
          <span>{typeof value === "string" ? value : JSON.stringify(value)}</span>
        </div>
      ))}
    </div>
  );
}

export function CheckpointDisplay({ data }: { data: Record<string, unknown> }) {
  const title = data.title as string || "检查点";
  const humanSummary = data.humanSummary as string || "";
  const currentFindings = data.currentFindings as string || "";
  const openQuestions = Array.isArray(data.openQuestions) ? data.openQuestions as string[] : [];
  const recommended = data.recommendedNextAction as string || "";
  const recommendedWorker = (data.recommendedWorker as Record<string, unknown> | undefined) ?? undefined;
  const promptUsed = (data.promptUsed as Record<string, unknown> | undefined) ?? undefined;
  const alternatives = Array.isArray(data.alternativeNextActions) ? data.alternativeNextActions as string[] : [];
  const stepType = data.stepType as string || "";

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="font-semibold text-sm">{title}</span>
        {stepType && <Badge variant="secondary" className="text-[10px]">{zhLabel(stepType)}</Badge>}
      </div>

      {humanSummary && <div className="text-sm leading-relaxed">{humanSummary}</div>}

      {currentFindings && (
        <ArtifactNotice title="研究发现">
          {currentFindings}
        </ArtifactNotice>
      )}

      {openQuestions.length > 0 && (
        <div className="text-xs">
          <div className="mb-1 font-medium text-muted-foreground">待确认问题</div>
          <ul className="list-disc list-inside text-xs space-y-0.5">
            {openQuestions.map((q, i) => <li key={i}>{q}</li>)}
          </ul>
        </div>
      )}

      {recommended && (
        <ArtifactNotice tone="green">
          <span className="font-medium">下一步： </span>
          <span>{recommended}</span>
        </ArtifactNotice>
      )}

      {recommendedWorker && (
        <ArtifactNotice tone="emerald">
          <span className="font-medium">下一步负责人： </span>
          <span>
            {zhLabel(String(recommendedWorker.roleName ?? ""))} ({zhLabel(String(recommendedWorker.nodeType ?? ""))}) - {String(recommendedWorker.label ?? "")}
          </span>
        </ArtifactNotice>
      )}

      {promptUsed && (
        <ArtifactNotice tone="slate">
          <span className="font-medium">使用的提示词： </span>
          <span>{String(promptUsed.title ?? "")}</span>
          <div className="mt-1 text-muted-foreground">
            {zhLabel(String(promptUsed.kind ?? ""))} - {String(promptUsed.objective ?? "")}
          </div>
        </ArtifactNotice>
      )}

      {alternatives.length > 0 && (
        <div className="text-xs text-muted-foreground">
          <span className="font-medium">备选方案： </span>
          {alternatives.join(" · ")}
        </div>
      )}
    </div>
  );
}

export function TaskGraphDisplay({ data }: { data: Record<string, unknown> }) {
  const nextTask = (
    (data.nextTask as Record<string, unknown> | undefined)
    ?? (Array.isArray(data.proposedNodeSpecs) ? data.proposedNodeSpecs[0] as Record<string, unknown> : undefined)
  );
  const dispatchPreviews = Array.isArray(data.dispatchPreviews)
    ? data.dispatchPreviews as NodeDispatchPreview[]
    : [];
  const nextTaskCount = typeof data.nextTaskCount === "number"
    ? data.nextTaskCount
    : typeof data.totalNodes === "number"
      ? data.totalNodes
      : (nextTask ? 1 : 0);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <Badge variant="outline" className="text-[10px]">
          下一步任务
        </Badge>
        <span className="text-xs text-muted-foreground">
          {nextTaskCount > 0 ? "已启用单任务分派。" : "当前没有排队任务。"}
        </span>
      </div>

      {nextTask ? (
        <ArtifactCard className="space-y-2">
          <div className="text-sm font-medium">{String(nextTask.label ?? "未命名任务")}</div>
          <div className="flex flex-wrap gap-1.5">
            {typeof nextTask.nodeType === "string" && (
              <Badge variant="secondary" className="text-[10px]">
                {zhLabel(String(nextTask.nodeType))}
              </Badge>
            )}
            {typeof nextTask.assignedRole === "string" && (
              <Badge variant="outline" className="text-[10px]">
                {zhLabel(String(nextTask.assignedRole))}
              </Badge>
            )}
            {typeof nextTask.contextTag === "string" && (
              <Badge variant="outline" className="text-[10px]">
                {String(nextTask.contextTag)}
              </Badge>
            )}
          </div>
          {Boolean(nextTask.input) && typeof nextTask.input === "object" && (
            <pre className="overflow-auto rounded bg-muted p-2 text-xs">
              {JSON.stringify(nextTask.input, null, 2)}
            </pre>
          )}
        </ArtifactCard>
      ) : (
        <div className="text-xs text-muted-foreground">该产物中未记录下一步任务。</div>
      )}

      {dispatchPreviews.length > 0 && (
        <ArtifactSection title={`工作节点负载预览（${dispatchPreviews.length}）`}>
          <div className="space-y-2">
            {dispatchPreviews.map((preview, index) => {
              const payload = preview.workerPayload && typeof preview.workerPayload === "object"
                ? preview.workerPayload as Record<string, unknown>
                : {};
              const deliverables = Array.isArray(preview.deliverables) ? preview.deliverables as string[] : [];
              const completionCriteria = Array.isArray(preview.completionCriteria) ? preview.completionCriteria as string[] : [];
              const requiredInputKeys = Array.isArray(preview.requiredInputKeys) ? preview.requiredInputKeys as string[] : [];

              return (
                <ArtifactCard key={String(preview.label ?? index)} className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-sm font-medium">{String(preview.label ?? `任务 ${index + 1}`)}</div>
                    {typeof preview.nodeType === "string" && (
                      <Badge variant="secondary" className="text-[10px]">
                        {zhLabel(String(preview.nodeType))}
                      </Badge>
                    )}
                    {typeof preview.assignedRole === "string" && (
                      <Badge variant="outline" className="text-[10px]">
                        {zhLabel(String(preview.assignedRole))}
                      </Badge>
                    )}
                  </div>

                  {typeof preview.templatePurpose === "string" && preview.templatePurpose && (
                    <div className="text-xs text-muted-foreground">{String(preview.templatePurpose)}</div>
                  )}

                  {deliverables.length > 0 && (
                    <SectionList title="交付物" items={deliverables} compact />
                  )}
                  {completionCriteria.length > 0 && (
                    <SectionList title="完成标准" items={completionCriteria} compact />
                  )}

                  {requiredInputKeys.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-medium text-muted-foreground">预期负载字段</div>
                      <div className="flex flex-wrap gap-1.5">
                        {requiredInputKeys.map((key) => (
                          <Badge key={key} variant="outline" className="text-[10px]">
                            {key}
                          </Badge>
                        ))}
                      </div>
                    </div>
                  )}

                  <pre className="overflow-auto rounded bg-muted p-2 text-xs">
                    {JSON.stringify(payload, null, 2)}
                  </pre>
                </ArtifactCard>
              );
            })}
          </div>
        </ArtifactSection>
      )}

      {typeof data.suggestedNextContextTag === "string" && data.suggestedNextContextTag && (
        <div className="text-xs text-muted-foreground">
          此任务后的上下文：{data.suggestedNextContextTag}
        </div>
      )}
    </div>
  );
}
