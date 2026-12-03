"use client";

import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Textarea } from "@/components/ui/textarea";
import {
  getCommunicationProtocolsForRole,
  getRoleColorToken,
  getStructuredRoleDefinition,
  getStructuredRoleDisplayName,
  listStructuredRoleDefinitions,
  RESEARCHER_ROLE_ID,
} from "@/lib/deep-research/role-registry";
import type { DeepResearchArtifact, DeepResearchNode, ModelRole } from "@/lib/deep-research/types";
import { Brain, Send, Sparkles } from "lucide-react";

interface RoleStudioPanelProps {
  nodes: DeepResearchNode[];
  artifacts: DeepResearchArtifact[];
  selectedNode: DeepResearchNode | null;
  resolvedModel?: { provider: string; modelId: string } | null;
  modelOverrides?: Partial<Record<ModelRole, { provider: string; modelId: string }>> | null;
  onSelectRoleNode?: (nodeId: string) => void;
  onSendMessage: (
    content: string,
    options?: {
      relatedNodeId?: string;
      metadata?: Record<string, unknown>;
      relatedArtifactIds?: string[];
    },
  ) => Promise<boolean>;
}

// 界面展示用的中文化映射，不改变后端数据里的枚举字面量。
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
  // 提示词/技能类型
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
  result_analysis: "结果分析",
  artifact_packaging: "产物封装",
  coordination: "协调",
  // 协作类型
  delegation: "委派",
  review: "审核",
  feedback: "反馈",
  reuse: "复用",
};

function zhLabel(value: string): string {
  return UI_LABEL_ZH[value] ?? value;
}

function isRoleNode(node: DeepResearchNode): boolean {
  return typeof node.input?.roleId === "string";
}

function getRoleIdFromNode(node: DeepResearchNode | null): ModelRole {
  const roleId = node?.input?.roleId;
  if (typeof roleId === "string") {
    return roleId as ModelRole;
  }
  return RESEARCHER_ROLE_ID;
}

function findRoleArtifact(
  artifacts: DeepResearchArtifact[],
  nodeId: string | null,
): DeepResearchArtifact | null {
  if (!nodeId) {
    return null;
  }

  return artifacts.find((artifact) => artifact.nodeId === nodeId) ?? null;
}

export function RoleStudioPanel({
  nodes,
  artifacts,
  selectedNode,
  resolvedModel,
  modelOverrides,
  onSelectRoleNode,
  onSendMessage,
}: RoleStudioPanelProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  // 角色卡片即使没有关联的工作流节点，也应该能点开查看定义与发送指令。
  const [manualRoleId, setManualRoleId] = useState<ModelRole | null>(null);

  const roleNodes = useMemo(
    () => nodes.filter(isRoleNode),
    [nodes],
  );

  // 从路线图选中节点时，详情切回该节点对应的角色。
  useEffect(() => {
    setManualRoleId(null);
  }, [selectedNode?.id]);

  const activeRoleId = manualRoleId ?? getRoleIdFromNode(selectedNode);
  const activeRole = getStructuredRoleDefinition(activeRoleId);
  const activeRoleNode = roleNodes.find((node) => getRoleIdFromNode(node) === activeRoleId) ?? null;
  const activeRoleArtifact = findRoleArtifact(artifacts, activeRoleNode?.id ?? null);
  const activeProtocols = getCommunicationProtocolsForRole(activeRoleId);
  const latestRoleRuntimeNode = useMemo(
    () =>
      [...nodes]
        .reverse()
        .find((node) => node.assignedRole === activeRoleId && typeof node.assignedModel === "string" && node.assignedModel.length > 0) ?? null,
    [activeRoleId, nodes],
  );
  const activeRoleOverride = modelOverrides?.[activeRoleId];
  const activeRoleModel = activeRoleOverride
    ? `${activeRoleOverride.provider}/${activeRoleOverride.modelId}`
    : resolvedModel
      ? `${resolvedModel.provider}/${resolvedModel.modelId}`
      : latestRoleRuntimeNode?.assignedModel ?? null;

  if (!activeRole) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        当前会话暂无结构化角色定义。
      </div>
    );
  }

  const quickPrompts = activeRole.prompts.slice(0, 3);

  const handleSend = async () => {
    const content = draft.trim();
    if (!content || sending) {
      return;
    }

    setSending(true);
    const submitted = draft;
    try {
      const saved = await onSendMessage(content, {
        relatedNodeId: activeRoleNode?.id,
        metadata: {
          source: "role_studio",
          roleId: activeRole.roleId,
          roleName: activeRole.roleName,
          roleStudioMode: activeRoleNode ? "linked_node" : "session_instruction",
        },
        relatedArtifactIds: activeRoleArtifact ? [activeRoleArtifact.id] : undefined,
      });
      if (saved) setDraft(current => current === submitted ? "" : current);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex h-full min-h-0">
      <div className="w-[260px] shrink-0 border-r border-border/50 bg-muted/10">
        <ScrollArea className="h-full">
          <div className="p-3 space-y-2">
            <div className="rounded-lg border border-border/60 bg-background p-3">
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-violet-500" />
                <div className="text-sm font-semibold">角色配置</div>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
                在自动研究标签页中，可直接向研究员或任意工作角色发送消息。
              </p>
            </div>

            {listStructuredRoleDefinitions().map((role) => {
              const roleNode = roleNodes.find((node) => getRoleIdFromNode(node) === role.roleId) ?? null;
              const isActive = role.roleId === activeRoleId;

              return (
                <button
                  key={role.roleId}
                  type="button"
                  onClick={() => {
                    setManualRoleId(role.roleId as ModelRole);
                    if (roleNode?.id) {
                      onSelectRoleNode?.(roleNode.id);
                    }
                  }}
                  className={`w-full rounded-lg border p-3 text-left transition-colors ${
                    isActive
                      ? "border-primary/40 bg-primary/5"
                      : "border-border/60 bg-background hover:bg-muted/40"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-sm font-medium">{zhLabel(role.roleName)}</div>
                      <div className="mt-1 text-[11px] text-muted-foreground">
                        {zhLabel(role.workflowSegment)}
                      </div>
                    </div>
                    <Badge variant="secondary" className={`text-[10px] ${getRoleColorToken(role.roleId)}`}>
                      {role.category === "main_brain" ? "协调角色" : "专业角色"}
                    </Badge>
                  </div>
                </button>
              );
            })}
          </div>
        </ScrollArea>
      </div>

      <ScrollArea className="flex-1 min-w-0">
        <div className="p-4 space-y-4">
          <div className="flex items-start justify-between gap-3 rounded-xl border border-border/60 bg-background p-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h3 className="text-base font-semibold">{zhLabel(activeRole.roleName)}</h3>
                <Badge variant="secondary" className={`text-[10px] ${getRoleColorToken(activeRole.roleId)}`}>
                  {zhLabel(activeRole.workflowSegment)}
                </Badge>
                {activeRoleModel && (
                  <Badge variant="outline" className="text-[10px] font-mono">
                    模型：{activeRoleModel}{activeRoleOverride ? "（覆盖）" : ""}
                  </Badge>
                )}
              </div>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {activeRole.corePositioning}
              </p>
            </div>
            <Badge variant="outline" className="text-[10px]">
              节点关联：{activeRoleNode ? "是" : "否"}
            </Badge>
          </div>

          <Card>
            <CardHeader className="pb-3">
              <CardTitle className="text-sm">角色指令撰写</CardTitle>
              <CardDescription className="text-xs">
                向{zhLabel(activeRole.roleName)}发送结构化指令。会话会将该请求归属到此角色，并生成协作产物。
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex flex-wrap gap-2">
                {quickPrompts.map((prompt) => (
                  <Button
                    key={prompt.title}
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-7 px-2 text-[11px]"
                    onClick={() => {
                      setDraft(`${prompt.title}: ${prompt.objective}`);
                    }}
                  >
                    <Sparkles className="mr-1 h-3 w-3" />
                    {prompt.title}
                  </Button>
                ))}
              </div>
              <Textarea
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                placeholder={`为${zhLabel(activeRole.roleName)}撰写结构化指令…`}
                className="min-h-[120px] resize-none text-sm"
              />
              <div className="flex items-center justify-between gap-3">
                <p className="text-[11px] text-muted-foreground">
                  此处发送的消息会进入现有的自动研究会话流程。若存在对应的结构化角色节点，消息将挂载到该节点；否则将作为定向到该角色的会话指令保存。
                </p>
                <Button
                  size="sm"
                  className="h-8 gap-1.5"
                  onClick={handleSend}
                  disabled={!draft.trim() || sending}
                >
                  <Send className="h-3.5 w-3.5" />
                  发送给{zhLabel(activeRole.roleName)}
                </Button>
              </div>
            </CardContent>
          </Card>

          <div className="grid gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">提示词契约</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {activeRole.prompts.map((prompt) => (
                  <div key={`${activeRole.roleId}-${prompt.title}`} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">{prompt.title}</div>
                      <Badge variant="outline" className="text-[10px]">
                        {zhLabel(prompt.kind)}
                      </Badge>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {prompt.objective}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {prompt.requiredSections.map((section) => (
                        <Badge key={section} variant="secondary" className="text-[10px]">
                          {section}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">技能</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {activeRole.skills.map((skill) => (
                  <div key={skill.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">{skill.name}</div>
                      <Badge variant="outline" className="text-[10px]">
                        {zhLabel(skill.kind)}
                      </Badge>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {skill.purpose}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {skill.outputs.map((output) => (
                        <Badge key={output} variant="secondary" className="text-[10px]">
                          {output}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">协作路径</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {activeRole.collaborations.map((item, index) => (
                  <div key={`${item.partnerRoleId}-${item.collaborationType}-${index}`} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">
                        {zhLabel(getStructuredRoleDisplayName(item.partnerRoleId))}
                      </div>
                      <Badge variant="outline" className="text-[10px]">
                        {zhLabel(item.collaborationType)}
                      </Badge>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {item.trigger}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {item.expectedResponse.map((response) => (
                        <Badge key={response} variant="secondary" className="text-[10px]">
                          {response}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-sm">通信协议</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {activeProtocols.map((protocol) => (
                  <div key={protocol.id} className="rounded-lg border border-border/60 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">
                        {zhLabel(getStructuredRoleDisplayName(protocol.fromRoleId))} → {zhLabel(getStructuredRoleDisplayName(protocol.toRoleId))}
                      </div>
                      <Badge variant="outline" className="text-[10px]">
                        协议
                      </Badge>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                      {protocol.goal}
                    </p>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {protocol.responseContract.map((item) => (
                        <Badge key={item} variant="secondary" className="text-[10px]">
                          {item}
                        </Badge>
                      ))}
                    </div>
                  </div>
                ))}
              </CardContent>
            </Card>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}
