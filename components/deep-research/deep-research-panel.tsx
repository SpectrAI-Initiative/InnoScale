"use client";

import { CREDIT_LIMIT_LABEL, CREDIT_SUPPORT_URL } from "@/lib/billing/client-notice";
import { useState, useCallback, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Play, RotateCcw, Check } from "lucide-react";
import { toast } from "sonner";
import {
  useDeepResearchSessions,
  useDeepResearchSession,
  useDeepResearchMessages,
  useDeepResearchNodes,
  useDeepResearchArtifacts,
  useDeepResearchEvents,
} from "@/lib/hooks/use-deep-research";
import { IntakeScreen, LEAD_ROLE_OPTIONS } from "./intake-screen";
import { ResearchChat } from "./research-chat";
import { FinalReportView } from "./final-report-view";
import { WorkflowGraph } from "./workflow-graph";
import { NodeDetailDrawer } from "./node-detail-drawer";
import { RoleStudioPanel } from "./role-studio-panel";
import type { ConfirmationOutcome, DeepResearchSession, ModelRole, SessionStatus } from "@/lib/deep-research/types";
import type { ResearchFocus } from "@/lib/shell/surface";
import { nextResearchName } from "@/lib/agent/session-title";
import {
  canStartSession,
  isAwaitingConfirmationSessionStatus,
  isCompletedSessionStatus,
} from "@/lib/deep-research/session-status";

type PanelView = "list" | "intake" | "session";
type TabView = "chat" | "roadmap" | "roles";
type SessionMessageOptions = {
  relatedNodeId?: string;
  metadata?: Record<string, unknown>;
  relatedArtifactIds?: string[];
};

interface DeepResearchPanelProps {
  workspaceId: string;
  focus?: ResearchFocus;
  onFocusChange?: (focus: ResearchFocus) => void;
  onBackToAgent?: () => void;
  onRenameSession?: (session: DeepResearchSession) => void;
  onDeleteSession?: (session: DeepResearchSession) => void;
}

const TAB_LABELS: Record<TabView, string> = {
  chat: "研究对话",
  roadmap: "研究路线",
  roles: "角色配置",
};

const TAB_ORDER = Object.keys(TAB_LABELS) as TabView[];

/* 把动态 DAG 节点归到 4 个可读阶段，让用户一眼看懂研究推进到哪一步。 */
const PHASES = [
  { name: "明确问题", types: ["intake", "plan", "skill_route"] },
  { name: "检索证据", types: ["evidence_gather", "evidence_extract", "retrieve", "data_download", "preprocess", "summarize", "literature_intelligence_analyst"] },
  { name: "分析验证", types: ["synthesize", "review", "audit", "debate", "pivot_refine", "claim_verify", "validation_plan", "resource_request", "execute", "monitor", "result_collect", "result_compare", "experiment_repair", "hardware_detect", "sentinel_check", "approve"] },
  { name: "形成报告", types: ["final_report"] },
] as const;

type PhaseState = "done" | "current" | "todo";

const TERMINAL_NODE_STATUSES = ["completed", "skipped", "superseded"];

/**
 * 阶段状态必须是单调递增的：一旦研究推进到第 N 阶段，前面 N-1 个阶段都应显示“已完成”。
 * 直接从每个阶段的节点状态独立推导会出现倒挂——例如研究员的 audit 节点属于“分析验证”
 * 阶段、先于文献检索完成，于是第 3 阶段显示完成而第 1、2 阶段仍是灰色。
 *
 * 正确做法：先定位“当前阶段”（最靠后的未完成/活跃节点所在阶段；节点全完成但会话未结束时
 * 取最后一个有节点的阶段），再把 current 之前的阶段一律标记为 done。
 */
function phaseStates(nodes: Array<{ nodeType: string; status: string }>, status: string): PhaseState[] {
  const inPhase = PHASES.map((phase) =>
    nodes.filter((n) => (phase.types as readonly string[]).includes(n.nodeType)),
  );

  const hasPending = inPhase.map((list) =>
    list.some((n) => !TERMINAL_NODE_STATUSES.includes(n.status)),
  );
  const hasNodes = inPhase.map((list) => list.length > 0);

  // 1) 最靠后的未完成/活跃节点 → 当前阶段。
  let current = hasPending.lastIndexOf(true);
  // 2) 没有未完成节点：按会话状态推断（规划期=阶段0，其余至少进入检索）。
  if (current < 0) {
    const lastWithNodes = hasNodes.lastIndexOf(true);
    if (lastWithNodes >= 0) {
      current = lastWithNodes;
    } else {
      current = status === "intake" || status === "planning" ? 0 : 1;
    }
  }

  return PHASES.map((_, i) => (i < current ? "done" : i === current ? "current" : "todo"));
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const data = await response.json().catch(() => null);
  return (data && typeof data.error === "string" && data.error) || fallback;
}

/** 主导角色切换面板：会话进行中也能改，从下一个执行步骤生效。 */
function RoleSwitcher({
  currentRole,
  disabled,
  onSelect,
}: {
  currentRole: string | undefined;
  disabled: boolean;
  onSelect: (role: string) => void;
}) {
  return (
    <div className="dr-roles">
      <div className="dr-roles-head">
        <h3>主导角色</h3>
        <p>选择本次研究由哪个角色主导。切换后，从下一个执行步骤开始生效。</p>
      </div>
      <div className="dr-roles-grid">
        {LEAD_ROLE_OPTIONS.map((option) => {
          const active = (currentRole ?? "researcher") === option.value;
          return (
            <button
              key={option.value}
              type="button"
              disabled={disabled}
              className={`dr-role-card${active ? " on" : ""}`}
              onClick={() => onSelect(option.value)}
            >
              <span className="dr-role-top">
                <span className="dr-role-name">{option.label}</span>
                {active ? <Check size={15} /> : null}
              </span>
              <span className="dr-role-desc">{option.description}</span>
            </button>
          );
        })}
      </div>
      {disabled ? <p className="dr-roles-note">研究已结束，无法再切换角色。</p> : null}
    </div>
  );
}

export function DeepResearchPanel({
  workspaceId,
  focus,
  onFocusChange,
  onBackToAgent,
  onRenameSession,
  onDeleteSession,
}: DeepResearchPanelProps) {
  // 初始视图直接跟随 focus：点左栏已有任务时首帧就是结果页，不再闪一下新建页。
  const initialView: PanelView = focus
    ? focus.intake
      ? "intake"
      : focus.sessionId
        ? "session"
        : "list"
    : "list";
  const [view, setView] = useState<PanelView>(initialView);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(focus?.sessionId ?? null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<TabView>("chat");
  // 上方「主导角色」卡片点击后，聚焦下方详情到该角色（只展示它的介绍）。
  const [focusedRole, setFocusedRole] = useState<ModelRole | null>(null);

  const { sessions, mutate: mutateSessions } = useDeepResearchSessions(workspaceId);
  const { session, mutate: mutateSession } = useDeepResearchSession(activeSessionId ?? undefined);
  const { messages, mutate: mutateMessages } = useDeepResearchMessages(activeSessionId ?? undefined);
  const { nodes, mutate: mutateNodes } = useDeepResearchNodes(activeSessionId ?? undefined);
  const { artifacts, mutate: mutateArtifacts } = useDeepResearchArtifacts(activeSessionId ?? undefined);
  const { events } = useDeepResearchEvents(activeSessionId ?? undefined);
  const activeSessionPath = activeSessionId ? `/api/deep-research/sessions/${activeSessionId}` : null;

  // 研究推进到确认点时主动提示，否则用户会以为页面没有产出。
  const previousStatusRef = useRef<SessionStatus | null>(null);
  useEffect(() => {
    const previous = previousStatusRef.current;
    previousStatusRef.current = session?.status ?? null;
    if (
      session &&
      isAwaitingConfirmationSessionStatus(session.status) &&
      previous &&
      !isAwaitingConfirmationSessionStatus(previous)
    ) {
      toast.success("研究已生成结果，请在下方查看并确认后继续");
    }
  }, [session?.status]);

  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? null;
  const isInterfaceOnly = session?.config.interfaceOnly === true;
  const refreshActiveSessionResources = useCallback(async () => {
    await Promise.all([
      mutateSession(),
      mutateMessages(),
      mutateNodes(),
      mutateArtifacts(),
    ]);
  }, [mutateArtifacts, mutateMessages, mutateNodes, mutateSession]);
  const resetSessionChrome = useCallback(() => {
    setSelectedNodeId(null);
    setDrawerOpen(false);
  }, []);
  const runSessionRequest = useCallback(
    async <T,>(
      pathSuffix: string,
      init: RequestInit,
      fallbackError: string,
      onCreditLimit?: () => void,
    ): Promise<T | null> => {
      if (!activeSessionPath) {
        return null;
      }

      try {
        const response = await fetch(`${activeSessionPath}${pathSuffix}`, init);
        if (response.status === 402) {
          if (onCreditLimit) {
            onCreditLimit();
            return null;
          }
          toast.error(CREDIT_LIMIT_LABEL, { action: CREDIT_SUPPORT_URL ? {
            label: "联系产品团队", onClick: () => { if (CREDIT_SUPPORT_URL) window.location.assign(CREDIT_SUPPORT_URL); },
          } : undefined });
          return null;
        }
        if (!response.ok) {
          throw new Error(await readErrorMessage(response, fallbackError));
        }
        return response.status === 204 ? null : ((await response.json().catch(() => null)) as T | null);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : fallbackError);
        return null;
      }
    },
    [activeSessionPath],
  );

  // --- Navigation ---

  const handleOpenSession = useCallback((sessionId: string) => {
    setActiveSessionId(sessionId);
    setView("session");
    resetSessionChrome();
    onFocusChange?.({ sessionId, intake: false });
  }, [onFocusChange, resetSessionChrome]);

  // --- Intake ---

  const handleIntakeCreated = useCallback(
    (sessionId: string) => {
      mutateSessions();
      setActiveSessionId(sessionId);
      setView("session");
      onFocusChange?.({ sessionId, intake: false });
    },
    [mutateSessions, onFocusChange]
  );

  const handleIntakeCancel = useCallback(() => {
    onBackToAgent?.();
  }, [onBackToAgent]);

  const focusKey = focus
    ? `${focus.intake ? "intake" : "session"}:${focus.sessionId ?? "none"}`
    : "";
  const appliedFocus = useRef(focusKey);
  useEffect(() => {
    if (!focus || appliedFocus.current === focusKey) return;
    appliedFocus.current = focusKey;
    if (focus.intake) {
      setView("intake");
      return;
    }
    if (focus.sessionId) {
      setActiveSessionId(focus.sessionId);
      setView("session");
      resetSessionChrome();
      return;
    }
    setActiveSessionId(null);
    setView("intake");
  }, [focus, focusKey, resetSessionChrome]);

  // --- Session actions ---

  const handleSendMessage = useCallback(
    async (content: string, options?: SessionMessageOptions, onCreditLimit?: () => void) => {
      const response = await runSessionRequest<{ message: unknown; reply: unknown; autoAction: unknown }>(
        "/message",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            content,
            relatedNodeId: options?.relatedNodeId,
            metadata: options?.metadata,
            relatedArtifactIds: options?.relatedArtifactIds,
          }),
        },
        "发送消息失败",
        onCreditLimit,
      );
      if (!response) return false;
      void refreshActiveSessionResources().catch(() => undefined);
      return true;
    },
    [refreshActiveSessionResources, runSessionRequest],
  );

  const handleApprove = useCallback(
    async (nodeId: string, approved: boolean, feedback?: string) => {
      const response = await runSessionRequest<{ success: boolean; message?: string; applied?: boolean }>(
        "/approve",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nodeId, approved, feedback }),
        },
        "处理审批失败",
      );
      if (response) {
        await refreshActiveSessionResources();
        if (response.message) {
          toast(response.message);
        }
      }
    },
    [refreshActiveSessionResources, runSessionRequest],
  );

  const handleConfirm = useCallback(
    async (nodeId: string, outcome: ConfirmationOutcome, feedback?: string) => {
      const response = await runSessionRequest<{ started: boolean; running: boolean; message?: string; applied?: boolean }>(
        "/confirm",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ nodeId, outcome, feedback }),
        },
        "处理确认失败",
      );
      if (response) {
        await refreshActiveSessionResources();

        window.setTimeout(() => {
          void refreshActiveSessionResources();
        }, 800);

        window.setTimeout(() => {
          void refreshActiveSessionResources();
        }, 2200);

        if (response.message) {
          toast(response.message);
          return;
        }
        toast.success(
          outcome === "confirmed"
            ? "已确认，继续研究"
            : outcome === "stopped"
              ? "研究已停止"
              : "反馈已发送，正在调整研究计划"
        );
      }
    },
    [refreshActiveSessionResources, runSessionRequest],
  );

  const handleStartRun = useCallback(async () => {
    const response = await runSessionRequest<{ started: boolean; running: boolean; disabled?: boolean; message?: string }>(
      "/run",
      { method: "POST" },
      "启动研究失败",
    );
    if (response) {
      await refreshActiveSessionResources();
      if (response.disabled) {
        toast(response.message ?? "当前是界面预览模式，自动研究未启动。");
        return;
      }
      toast.success("研究已启动");
    }
  }, [refreshActiveSessionResources, runSessionRequest]);

  const handleNodeSelect = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId);
    setDrawerOpen(true);
  }, []);

  const handleRoleSelect = useCallback(
    async (role: string) => {
      const response = await runSessionRequest<{ success?: boolean }>(
        "",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ leadRole: role }),
        },
        "切换角色失败",
      );
      if (response) {
        await mutateSession();
        const label = LEAD_ROLE_OPTIONS.find((option) => option.value === role)?.label ?? role;
        toast.success(`已切换为主导角色：${label}`);
      }
    },
    [runSessionRequest, mutateSession],
  );

  // 已有任务的数据还在加载时显示占位，不要误落到「新建深度研究」表单闪一下。
  if (focus?.sessionId && !focus.intake && !session) {
    return (
      <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
        正在载入研究任务…
      </div>
    );
  }

  // 列表页已移除：没有选中会话时直接进入新建页，左栏负责切换已有任务。
  if (view === "intake" || view === "list" || !activeSessionId || !session) {
    // 点左栏「+」时已预建空任务：用它的标题继续填写，提交时更新而非重建。
    const preset = focus?.intake && focus.sessionId
      ? sessions.find((s) => s.id === focus.sessionId)
      : undefined;
    const intakeTitle = preset?.title ?? nextResearchName(sessions.map((s) => s.title));
    return (
      <IntakeScreen
        workspaceId={workspaceId}
        defaultTitle={intakeTitle}
        presetSessionId={preset?.id ?? null}
        onCreated={handleIntakeCreated}
        onCancel={handleIntakeCancel}
      />
    );
  }

  const isCompleted = isCompletedSessionStatus(session.status);
  const isFailed = session.status === "failed";
  const canStart = canStartSession(session.status);
  const phases = phaseStates(nodes, session.status);

  return (
    <div className="flex flex-col h-full">
      {/* 研究流程：把动态节点 DAG 收敛成四个阶段，明确当前推进位置。 */}
      {!isCompleted && (
        <div className="dr-phases">
          <div className="dr-phases-row">
            {PHASES.map((phase, i) => {
              const state = phases[i];
              return (
                <div key={phase.name} className={`dr-phase ${state}`}>
                  <span className="dr-phase-num">{state === "done" ? "✓" : i + 1}</span>
                  <span>{phase.name}</span>
                </div>
              );
            })}
          </div>
          <div className="dr-phases-hint">
            <span>研究按「明确问题 → 检索证据 → 分析验证 → 形成报告」推进；关键节点会暂停等待你确认。</span>
            <span className="dr-phases-acts">
              {isInterfaceOnly && <span className="dr-session-tag">仅界面预览</span>}
              {canStart && !isFailed && (
                <Button size="sm" className="h-7 px-3 gap-1" onClick={handleStartRun}>
                  <Play className="h-3 w-3" />
                  <span className="text-xs">{session.status === "intake" ? "开始研究" : "继续研究"}</span>
                </Button>
              )}
              {isFailed && (
                <Button size="sm" variant="outline" className="h-7 px-3 gap-1" onClick={handleStartRun}>
                  <RotateCcw className="h-3 w-3" />
                  <span className="text-xs">重试</span>
                </Button>
              )}
            </span>
          </div>
        </div>
      )}

      {/* Main content */}
      <div className="flex-1 min-h-0">
        <div className="flex h-full flex-col">
          {isCompleted ? (
            <FinalReportView session={session} artifacts={artifacts} />
          ) : (
            <>
              <div className="flex gap-0.5 px-2 py-1 border-b border-border/50 bg-muted/20 shrink-0">
                {TAB_ORDER.map((tab) => (
                  <button
                    key={tab}
                    onClick={() => setActiveTab(tab)}
                    className={`px-2 py-1 text-[11px] rounded transition-colors ${
                      activeTab === tab
                        ? "bg-primary text-primary-foreground"
                        : "text-muted-foreground hover:text-foreground hover:bg-muted"
                    }`}
                  >
                    {TAB_LABELS[tab]}
                  </button>
                ))}
              </div>
              <div className="flex-1 min-h-0">
                {activeTab === "chat" && (
                  <ResearchChat
                    key={session.id}
                    session={session}
                    messages={messages}
                    nodes={nodes}
                    artifacts={artifacts}
                    onSendMessage={(content, onCreditLimit) => handleSendMessage(content, undefined, onCreditLimit)}
                    onApprove={handleApprove}
                    onConfirm={handleConfirm}
                  />
                )}
                {activeTab === "roadmap" && (
                  <WorkflowGraph nodes={nodes} onNodeSelect={handleNodeSelect} />
                )}
                {activeTab === "roles" && (
                  <div className="flex h-full min-h-0 flex-col">
                  <RoleSwitcher currentRole={session.config.leadRole} disabled={isCompleted || isFailed} onSelect={(role) => {
                    setFocusedRole(role as ModelRole);
                    void handleRoleSelect(role);
                  }} />
                  <div className="min-h-0 flex-1">
                  <RoleStudioPanel
                    nodes={nodes}
                    artifacts={artifacts}
                    selectedNode={selectedNode}
                    resolvedModel={session.config.resolvedModel ?? null}
                    modelOverrides={session.config.modelOverrides ?? null}
                    focusedRoleId={focusedRole}
                    onSendMessage={handleSendMessage}
                  />
                  </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Node detail drawer */}
      <NodeDetailDrawer
        node={selectedNode}
        messages={messages}
        artifacts={artifacts}
        events={events}
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        onApprove={handleApprove}
        onSendMessage={handleSendMessage}
      />
    </div>
  );
}
