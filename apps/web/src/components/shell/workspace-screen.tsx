import { lazy, Suspense, useCallback, useMemo, useState, useEffect, useRef, useSyncExternalStore } from "react";
import { useSearchParams } from "react-router";
import { seedDeepResearch } from "@/lib/demo-seed";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";
import { useShellRouter } from "@/lib/shell/router";
import { trackButtonClick } from "@/lib/telemetry/client";
import { clearTelemetryWorkspaceContext, setTelemetryWorkspaceContext } from "@/lib/telemetry/context";
import { useTranslations } from "@/i18n";
import { pathAfterWorkspaceDelete } from "@/lib/workspaces/landing";
import { toast } from "sonner";
import { mutate as mutateSWR } from "swr";
import { Zap, FileText, Copy, Download, PanelRightClose, ArrowLeft, Maximize2, Minimize2 } from "lucide-react";
import { CreateWorkspaceDialog } from "@/components/workspaces/create-workspace-dialog";
import { ConfirmDialog, useConfirmDialog } from "@/components/ui/confirm-dialog";
import { AgentRuntimeView } from "@/features/agent-runtime/agent-runtime-view";
import { HostOverviewProvider } from "@/features/agent-runtime/host-overview";
import { useHostOverview } from "@/features/agent-runtime/host-overview-context";
import { HostCapsule } from "@/features/agent-runtime/host-capsule";
import {
  clearBackgroundLaunch,
  getBackgroundLaunchEpoch,
  hasHandingOffBackgroundLaunch,
  hasQueuedBackgroundLaunch,
  hasStartingBackgroundLaunch,
  subscribeBackgroundLaunches,
} from "@/features/agent-runtime/background-launches";
import { readSessionDraft } from "@/features/agent-runtime/session-drafts";
import type { DisplayHostState } from "@/features/agent-runtime/host-copy";
import { FilePreviewPanel } from "@/components/preview/file-preview-panel";
import { useWorkspaces } from "@/lib/hooks/use-workspaces";
import { useAgentSessions } from "@/lib/hooks/use-agent-sessions";
import { useDeepResearchSessions } from "@/lib/hooks/use-deep-research";
import { nextResearchName, deriveSessionTitle, isDefaultSessionName } from "@/lib/agent/session-title";
import type { DeepResearchSession } from "@/lib/deep-research/types";
import { CREDIT_LIMIT_LABEL, CREDIT_SUPPORT_URL } from "@/lib/billing/client-notice";
import {
  buildWorkspaceHref, closePreview, openPreview, parseShellSurface,
  researchFocusOf, surfaceFromResearchFocus,
  type ResearchFocus, type ShellSurface, type ShellView,
} from "@/lib/shell/surface";
import type { Workspace } from "@/types";
import { WorkspaceRail } from "./workspace-rail";
import { SidebarResizeHandle } from "./sidebar-resize-handle";
import { useWorkspaceSidebarLayout } from "./use-workspace-sidebar-layout";
import type { SettingsSection } from "./settings-nav";

interface WorkspaceScreenProps {
  workspace: Workspace;
  workspaceRoots: string[];
}

const SESSIONS_TOAST_ID = "agent-sessions-load";

// Only the Agent surface is needed on first paint; the other views load when opened.
const DeepResearchPanel = lazy(() =>
  import("@/components/deep-research/deep-research-panel").then((mod) => ({ default: mod.DeepResearchPanel })),
);
const LibraryView = lazy(() => import("./library-view").then((mod) => ({ default: mod.LibraryView })));
const SkillsView = lazy(() => import("./skills-view").then((mod) => ({ default: mod.SkillsView })));
const SettingsView = lazy(() => import("./settings-view").then((mod) => ({ default: mod.SettingsView })));

function ViewFallback() {
  const t = useTranslations("shell");
  return <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("loading")}</div>;
}

export function WorkspaceScreen(props: WorkspaceScreenProps) {
  // One host overview for the whole workspace shell: rail dots, the host
  // capsule, the conversation strip and the quota card all read it.
  return (
    <HostOverviewProvider>
      <WorkspaceScreenInner {...props} />
    </HostOverviewProvider>
  );
}

function WorkspaceScreenInner({ workspace, workspaceRoots }: WorkspaceScreenProps) {
  const t = useTranslations("shell");
  const tHome = useTranslations("home");
  const router = useShellRouter();
  const hosts = useHostOverview();
  const [searchParams] = useSearchParams();
  const surface = useMemo(() => parseShellSurface(searchParams), [searchParams]);
  const { workspaces, mutate: mutateWorkspaces } = useWorkspaces();
  const { scope, ready, isAuthDisabled } = useStorageScope();
  const {
    sessions,
    activeSessionId,
    setActiveSessionId,
    createSession,
    closeSession,
    renameSession,
    refresh: refreshSessions,
    hydrated,
    error: sessionsError,
    retry: retrySessions,
  } = useAgentSessions(workspace.id);
  const { sessions: researchSessions, mutate: mutateResearchSessions } = useDeepResearchSessions(workspace.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [previewMaximized, setPreviewMaximized] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("account");
  const [createOpen, setCreateOpen] = useState(false);
  const [railReady, setRailReady] = useState(false);
  const [railResizing, setRailResizing] = useState(false);
  const confirm = useConfirmDialog();
  const tCommon = useTranslations("common");
  const workspaceContainer = useRef<HTMLDivElement>(null);
  const {
    sidebarStyle,
    railCollapsed,
    toggleRailCollapsed,
    resizeSidebar,
  } = useWorkspaceSidebarLayout(workspaceContainer);

  // 首屏读完 localStorage 后再开过渡，避免刷新时侧栏闪一下。
  useEffect(() => {
    const frame = requestAnimationFrame(() => setRailReady(true));
    return () => cancelAnimationFrame(frame);
  }, []);

  // 会话列表只认 COS：拉不到时明说，并提供重试，而不是静默显示本地缓存。
  useEffect(() => {
    if (!sessionsError) {
      toast.dismiss(SESSIONS_TOAST_ID);
      return;
    }
    toast.error(t("sessionListLoadFailed"), {
      id: SESSIONS_TOAST_ID,
      action: { label: t("retry"), onClick: () => retrySessions() },
    });
  }, [sessionsError, retrySessions, t]);

  // 预览放大态：切换/关闭文件时复位，Esc 退出放大。
  useEffect(() => { setPreviewMaximized(false); }, [surface.previewPath]);
  useEffect(() => {
    if (!previewMaximized) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPreviewMaximized(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewMaximized]);

  // 旧数据迁移已提前到 useStorageScope 内同步完成（必须在会话渲染期初始化之前）。

  // 本地验证：仅单用户演示模式（未登录）灌入演示 Deep Research 会话。
  // 登录账号下不再注入演示会话，保证新账号是空的。
  useEffect(() => {
    if (isAuthDisabled && scope) void seedDeepResearch(scope, workspace.id);
  }, [isAuthDisabled, scope, workspace.id]);
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? sessions[0];
  const sessionNames = useMemo(() => new Map(sessions.map((session) => [session.id, session.name])), [sessions]);
  const launchEpoch = useSyncExternalStore(subscribeBackgroundLaunches, getBackgroundLaunchEpoch);
  const prevServerQueueIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const queue = hosts.overview?.queue;
    if (!queue) {
      prevServerQueueIdsRef.current = new Set();
      return;
    }
    const currentIds = new Set(queue.map((item) => item.productSessionId));
    let promoted = false;
    for (const prevId of prevServerQueueIdsRef.current) {
      if (!currentIds.has(prevId) && hosts.hostOf(prevId) !== null) {
        promoted = true;
        break;
      }
    }
    prevServerQueueIdsRef.current = currentIds;
    if (promoted) void refreshSessions();
  }, [hosts.overview?.queue, hosts.version, hosts, refreshSessions]);

  const railHostStateOf = useCallback(
    (sessionId: string): DisplayHostState => {
      const serverHost = hosts.hostOf(sessionId);
      const serverState = serverHost?.state ?? "none";
      // A server queue snapshot supersedes any local 429 placeholder. The
      // drawer and rail must agree even after a background handoff or release.
      if (hosts.overview?.queue !== undefined) {
        if (serverHost?.holdsSlot) {
          return (serverState === "starting" || serverState === "idle") &&
            launchEpoch >= 0 && hasHandingOffBackgroundLaunch(sessionId) ? "running" : serverState;
        }
        const queued = hosts.queueOf?.(sessionId);
        return queued ? queued.status === "dispatching" ? "starting" : "queued" : serverState;
      }
      if (serverState === "pausing" || serverState === "releasing") return serverState;
      // Only the overview can grant a slot. During a yield the previous
      // host may already be pausing before a replacement has been admitted.
      const starting = launchEpoch >= 0 && hasStartingBackgroundLaunch(sessionId);
      const handingOff = launchEpoch >= 0 && hasHandingOffBackgroundLaunch(sessionId);
      if (serverHost?.holdsSlot) {
        if (handingOff) return "running";
        if (starting && serverState !== "running") return "starting";
        return serverState;
      }
      if (hosts.queueOf?.(sessionId) || starting || handingOff ||
          (launchEpoch >= 0 && hasQueuedBackgroundLaunch(sessionId))) return "queued";
      return serverState;
    },
    [hosts, launchEpoch],
  );

  // The chat remounts on session / runtime changes; its `onFirstPrompt` callback
  // must read the freshest session list, not the render snapshot it captured.
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const autoRenamedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    setTelemetryWorkspaceContext({
      workspaceId: workspace.id,
      productSessionId: activeSession?.id ?? "",
      shellView: surface.view,
    });
    return () => clearTelemetryWorkspaceContext();
  }, [workspace.id, activeSession?.id, surface.view]);

  const go = (next: ShellSurface) => router.replace(buildWorkspaceHref(workspace.id, next));
  const [creatingSession, setCreatingSession] = useState(false);
  const creatingSessionRef = useRef(false);
  const manualEmptySessionsRef = useRef<Set<string>>(new Set());
  const newSession = async () => {
    if (!hydrated || creatingSessionRef.current) return;
    // Prevent spamming empty default-named sessions when the user already
    // created an unused blank conversation and clicks "+" repeatedly.
    const currentActive = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
    if (
      currentActive
      && manualEmptySessionsRef.current.has(currentActive.id)
      && isDefaultSessionName(currentActive.name)
      && !hosts.hostOf(currentActive.id)
      && !hosts.queueOf?.(currentActive.id)
      && !hasStartingBackgroundLaunch(currentActive.id)
      && !hasQueuedBackgroundLaunch(currentActive.id)
      && !readSessionDraft(scope, workspace.id, currentActive.id).trim()
    ) {
      go({ ...surface, view: "agent", previewPath: null });
      toast.info("当前已是空白新对话，可直接提问");
      window.setTimeout(() => {
        const box = document.querySelector<HTMLTextAreaElement>("[data-testid='cold-composer-input'], .oc-chat-form textarea");
        box?.focus();
      }, 0);
      return;
    }
    creatingSessionRef.current = true;
    setCreatingSession(true);
    try {
      const created = await createSession();
      if (created?.id) manualEmptySessionsRef.current.add(created.id);
    } catch {
      toast.error(t("sessionCreateFailed"));
      return;
    } finally {
      creatingSessionRef.current = false;
      setCreatingSession(false);
    }
    go({ ...surface, view: "agent", previewPath: null });
    toast.success(t("sessionCreated"));
  };
  const showView = (view: ShellView) => go({ ...surface, view, previewPath: view === "agent" ? surface.previewPath : null });
  const settingsReturnRef = useRef<ShellSurface | null>(null);
  const settingsReturnKey = scopeKey(scope ?? "anonymous", `innoscale:settings-return:${workspace.id}`);

  // 设置页来源需可跨刷新保留，否则直接打开设置页时只能回默认对话页。
  const openSettings = (section: SettingsSection = "account") => {
    setSettingsSection(section);
    settingsReturnRef.current = surface;
    try { sessionStorage.setItem(settingsReturnKey, JSON.stringify(surface)); } catch { /* 隐私模式下忽略 */ }
    router.push(buildWorkspaceHref(workspace.id, { ...surface, view: "settings", previewPath: null }));
  };
  const backFromSettings = () => {
    let from = settingsReturnRef.current;
    try {
      const cached = sessionStorage.getItem(settingsReturnKey);
      if (!from && cached) from = JSON.parse(cached) as ShellSurface;
      sessionStorage.removeItem(settingsReturnKey);
    } catch { /* 缓存损坏则忽略 */ }
    settingsReturnRef.current = null;
    if (from) router.back();
    else go({ ...surface, view: "agent", previewPath: null });
  };
  const focus = researchFocusOf(surface);

  // 深度研究：左栏「+」先预建空任务，右侧表单再补全（与 main 分支一致），含 402 额度处理。
  const createResearch = async () => {
    const title = nextResearchName(researchSessions.map((session) => session.title));
    try {
      const res = await fetch("/api/deep-research/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: workspace.id, title }),
      });
      if (res.status === 402) {
        toast.error(CREDIT_LIMIT_LABEL, {
          action: CREDIT_SUPPORT_URL ? {
            label: "联系产品团队",
            onClick: () => { if (CREDIT_SUPPORT_URL) window.location.assign(CREDIT_SUPPORT_URL); },
          } : undefined,
        });
        return;
      }
      if (!res.ok) throw new Error("create failed");
      const created = await res.json() as { id: string };
      await mutateResearchSessions();
      go(surfaceFromResearchFocus(surface, { sessionId: created.id, intake: true }));
    } catch {
      toast.error("新建研究失败，请重试");
    }
  };

  const renameResearch = async (session: DeepResearchSession) => {
    const title = await confirm.ask({
      title: t("rename"),
      description: t("renamePrompt"),
      inputValue: session.title,
      inputLabel: t("renamePrompt"),
      confirmLabel: tCommon("confirm"),
      cancelLabel: tCommon("cancel"),
      tone: "default",
    });
    const nextName = title?.trim();
    if (!nextName) return;
    trackButtonClick("session.research.rename", {
      uiZone: "rail",
      label: "重命名",
      targetId: session.id,
      fromValue: session.title,
      toValue: nextName,
    });
    void (async () => {
      try {
        const res = await fetch(`/api/deep-research/sessions/${session.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: nextName }),
        });
        if (!res.ok) throw new Error("rename failed");
        await mutateResearchSessions();
        toast.success(t("renamed"));
      } catch {
        toast.error(t("renameFailed"));
      }
    })();
  };

  const deleteResearch = async (session: DeepResearchSession) => {
    const ok = await confirm.ask({
      title: t("delete"),
      description: t("deleteSession", { name: session.title }),
      details: [t("deleteResearchDetail1"), t("deleteResearchDetail2")],
      confirmLabel: t("delete"),
      cancelLabel: tCommon("cancel"),
      tone: "destructive",
    });
    if (!ok) return;
    trackButtonClick("session.research.delete", { uiZone: "rail", label: "删除任务", targetId: session.id });
    void (async () => {
      try {
        const res = await fetch(`/api/deep-research/sessions/${session.id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("delete failed");
        await mutateResearchSessions();
        if (surface.view === "research" && surface.researchSessionId === session.id) {
          go(surfaceFromResearchFocus(surface, { sessionId: null, intake: true }));
        }
        toast.success(t("deleted"));
      } catch {
        toast.error(t("deleteFailed"));
      }
    })();
  };

  const openElsewhere = (targetWorkspaceId: string, targetSessionId?: string) => {
    if (scope && targetSessionId) {
      try {
        localStorage.setItem(scopeKey(scope, `agent-active-session:${targetWorkspaceId}`), targetSessionId);
      } catch {
        // storage full or private mode
      }
    }
    router.push(`/workspace/${encodeURIComponent(targetWorkspaceId)}`);
  };

  const selectAgentSession = (sessionId: string) => {
    if (!sessionsRef.current.some((session) => session.id === sessionId)) {
      const host = hosts.hostOf(sessionId);
      if (host?.workspaceId && host.workspaceId !== workspace.id) {
        openElsewhere(host.workspaceId, sessionId);
      }
      return;
    }
    setActiveSessionId(sessionId);
    go({ ...surface, view: "agent", previewPath: null });
  };

  const headerTitle =
    surface.view === "agent" ? (activeSession?.name ?? t("agentGroup")) :
    surface.view === "research" ? (researchSessions.find((i) => i.id === surface.researchSessionId)?.title ?? t("researchGroup")) :
    surface.view === "skills" ? "技能库" :
    surface.view === "library" ? "文献库" :
    surface.view === "settings" ? "设置" : "";

  return (
    <div
      ref={workspaceContainer}
      style={sidebarStyle}
      className={`app workspace-resizable${surface.previewPath ? " cf-open" : ""}${surface.view === "settings" ? " app-settings" : ""}${railCollapsed ? " rail-collapsed" : ""}${railReady ? " rail-ready" : ""}${railResizing ? " rail-resizing" : ""}`}
    >
      <WorkspaceRail
        workspaces={workspaces}
        current={workspace}
        sessions={sessions}
        sessionsHydrated={hydrated}
        creatingSession={creatingSession}
        hostStateOf={hosts.supported ? railHostStateOf : undefined}
        activeSessionId={activeSession?.id ?? ""}
        researchSessions={researchSessions}
        activeResearchId={surface.researchSessionId}
        researchActive={surface.view === "research"}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((open) => !open)}
        onCloseMenu={() => setMenuOpen(false)}
        onBrand={() => go({ ...surface, view: "agent", previewPath: null })}
        onSelectWorkspace={(workspaceId) => router.push(`/workspace/${encodeURIComponent(workspaceId)}`)}
        onCreateWorkspace={() => { setMenuOpen(false); setCreateOpen(true); }}
        onRenameWorkspace={() => {
          setMenuOpen(false);
          void (async () => {
            const name = await confirm.ask({
              title: t("rename"),
              description: t("workspaceRenamePrompt"),
              inputValue: workspace.name,
              inputLabel: t("workspaceName"),
              confirmLabel: tCommon("confirm"),
              cancelLabel: tCommon("cancel"),
              tone: "default",
            });
            const nextName = name?.trim();
            if (!nextName) return;
            trackButtonClick("workspace.rename", {
              uiZone: "rail",
              label: t("rename"),
              targetId: workspace.id,
              fromValue: workspace.name,
              toValue: nextName,
            });
            try {
              const res = await fetch(`/api/workspaces/${workspace.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: nextName }),
              });
              if (!res.ok) throw new Error("rename failed");
              // 左侧栏名称来自 useWorkspace(id) 的独立缓存，必须一并刷新才能立即生效
              await Promise.all([
                mutateWorkspaces(),
                mutateSWR(`/api/workspaces/${encodeURIComponent(workspace.id)}`),
              ]);
              toast.success(t("renamed"));
            } catch {
              toast.error(t("renameFailed"));
            }
          })();
        }}
        onDeleteWorkspace={() => {
          setMenuOpen(false);
          void (async () => {
            const ok = await confirm.ask({
              title: t("delete"),
              description: tHome("deleteConfirm"),
              details: [t("deleteWorkspaceDetail")],
              confirmLabel: t("delete"),
              cancelLabel: tCommon("cancel"),
              tone: "destructive",
            });
            if (!ok) return;
            trackButtonClick("workspace.delete", { uiZone: "rail", label: t("delete"), targetId: workspace.id });
            try {
              const res = await fetch(`/api/workspaces/${encodeURIComponent(workspace.id)}`, { method: "DELETE" });
              if (!res.ok) throw new Error("delete failed");
              const href = pathAfterWorkspaceDelete(workspaces, workspace.id);
              const remaining = workspaces.filter((item) => item.id !== workspace.id);
              try {
                await mutateWorkspaces(remaining, { revalidate: true });
              } catch { /* the next page reads the list again */ }
              toast.success(t("deleted"));
              router.replace(href);
            } catch {
              toast.error(t("deleteFailed"));
            }
          })();
        }}
        onSelectSession={(sessionId) => selectAgentSession(sessionId)}
        onRenameSession={(session) => {
          void (async () => {
            const name = await confirm.ask({
              title: t("rename"),
              description: t("renamePrompt"),
              inputValue: session.name,
              inputLabel: t("renamePrompt"),
              confirmLabel: tCommon("confirm"),
              cancelLabel: tCommon("cancel"),
              tone: "default",
            });
            const nextName = name?.trim();
            if (!nextName) return;
            trackButtonClick("session.agent.rename", {
              uiZone: "rail",
              label: "重命名",
              targetId: session.id,
              fromValue: session.name,
              toValue: nextName,
            });
            try {
              await renameSession(session.id, nextName);
              toast.success(t("renamed"));
            } catch {
              toast.error(t("renameFailed"));
            }
          })();
        }}
        onDeleteSession={(session) => {
          if (sessions.length <= 1) { toast.error(t("keepOneSession")); return; }
          void (async () => {
            const ok = await confirm.ask({
              title: t("delete"),
              description: t("deleteSession", { name: session.name }),
              details: [t("deleteSessionDetail")],
              confirmLabel: t("delete"),
              cancelLabel: tCommon("cancel"),
              tone: "destructive",
            });
            if (!ok) return;
            trackButtonClick("session.agent.delete", { uiZone: "rail", label: "删除任务", targetId: session.id });
            try {
              await closeSession(session.id);
              clearBackgroundLaunch(workspace.id, session.id);
              void hosts.refresh();
              go(closePreview({ ...surface, view: "agent" }));
              toast.success(t("deleted"));
            } catch {
              toast.error(t("deleteFailed"));
            }
          })();
        }}
        onCreateSession={() => { void newSession(); }}
        onSelectResearch={(sessionId) => go(surfaceFromResearchFocus(surface, { sessionId, intake: false }))}
        onCreateResearch={() => { void createResearch(); }}
        onRenameResearch={renameResearch}
        onDeleteResearch={deleteResearch}
        onOpenSettings={openSettings}
        settingsActive={surface.view === "settings"}
      />

      {surface.view !== "settings" && (
        <SidebarResizeHandle
          side="left"
          container={workspaceContainer}
          onResize={resizeSidebar}
          collapsed={railCollapsed}
          onToggleCollapse={toggleRailCollapsed}
          onResizeGestureChange={setRailResizing}
        />
      )}
      {surface.previewPath && (
        <SidebarResizeHandle
          side="right"
          container={workspaceContainer}
          onResize={resizeSidebar}
          onResizeGestureChange={setRailResizing}
        />
      )}

      <main className="mid">
        {/* 统一头部 —— demo 的 midhd/hdwrap */}
        <header className={`midhd${surface.view === "library" ? " midhd-library" : ""}`}>
          <div className="hdwrap">
            {(surface.view === "skills" || surface.view === "library") && (
              <button className="navback" type="button" data-tip="回到对话" aria-label="返回主对话" title="返回主对话" data-track-id="nav.agent.back" data-track-zone="header" onClick={() => showView("agent")}>
                <ArrowLeft />
              </button>
            )}
            <span className="mtitle">{headerTitle}</span>
            <div className="tabs">
              <HostCapsule
                sessionNames={sessionNames}
                currentSessionId={surface.view === "agent" ? (activeSession?.id ?? null) : null}
                onOpenSession={(sessionId) => selectAgentSession(sessionId)}
                onOpenElsewhere={(host) => {
                  if (host.workspaceId) openElsewhere(host.workspaceId, host.productSessionId);
                }}
                confirmRelease={(_host, name) =>
                  confirm.ask({
                    title: "释放正在运行的主机？",
                    description: `「${name}」还在执行任务，释放会中断这一轮。对话记录与文件会保留。`,
                    confirmLabel: "中断并释放",
                    cancelLabel: tCommon("cancel"),
                    tone: "destructive",
                  }).then(Boolean)
                }
              />
              <button className={`pill${surface.view === "skills" ? " on" : ""}`} type="button" data-tip="技能库" data-track-id="nav.skills.open" data-track-zone="header" onClick={() => showView("skills")}>
                <Zap /><span>技能库</span>
              </button>
              <button className={`pill${surface.view === "library" ? " on" : ""}`} type="button" data-tip="文献库" data-track-id="nav.library.open" data-track-zone="header" onClick={() => showView("library")}>
                <FileText /><span>文献库</span>
              </button>
            </div>
          </div>
        </header>

        <div className="viewbody">
          {surface.view === "agent" && (!hydrated || creatingSession) && (
            <div className="oc-chat oc-chat-blank-wait" role="status" aria-live="polite" data-testid="chat-loading-ellipsis">
              <span className="oc-chat-typing" aria-label="…"><span /><span /><span /></span>
            </div>
          )}
          {surface.view === "agent" && hydrated && !creatingSession && !activeSession && (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("noSessions")}</div>
          )}
          {surface.view === "agent" && hydrated && !creatingSession && activeSession && (
            <AgentRuntimeView
              workspaceId={workspace.id}
              sessionId={activeSession.id}
              sessionName={activeSession.name}
              storageScope={scope}
              onSelectSession={(sessionId) => selectAgentSession(sessionId)}
              onOpenElsewhere={openElsewhere}
              onOpenPreview={(path) => go(openPreview(surface, path))}
              onFirstPrompt={(text, targetSessionId) => {
                // Only default "新对话N" names are replaced by the first question,
                // mirroring the Deep Research intake behaviour. Read the freshest
                // sessions/active id from refs: the chat remounts on runtime changes
                // and a captured render snapshot can still hold the pre-rename name.
                const latest = sessionsRef.current;
                const id = targetSessionId || activeSessionIdRef.current || latest[0]?.id;
                if (id) manualEmptySessionsRef.current.delete(id);
                const current = targetSessionId
                  ? latest.find((s) => s.id === targetSessionId)
                  : (latest.find((s) => s.id === id) ?? activeSession);
                if (!current || !isDefaultSessionName(current.name)) return;
                if (autoRenamedRef.current.has(current.id)) return;
                const next = deriveSessionTitle(text);
                if (!next || next === current.name) return;
                autoRenamedRef.current.add(current.id);
                void renameSession(current.id, next).catch(() => {
                  // Allow a retry on a later turn if the first rename failed.
                  autoRenamedRef.current.delete(current.id);
                });
              }}
            />
          )}
          <Suspense fallback={<ViewFallback />}>
            {surface.view === "skills" && <SkillsView workspaceId={workspace.id} />}
            {/* 文献库常驻挂载：切到设置页/其他视图时不卸载。进行中的研究构思/讨论
                在后台继续跑完并写回状态与 localStorage，回来原样保留结果，
                不重跑、不重复扣算力。用 active 控制显隐，避免条件渲染导致组件卸载。 */}
            <LibraryView active={surface.view === "library"} />
            {surface.view === "research" && (
              <DeepResearchPanel
                workspaceId={workspace.id}
                focus={focus}
                onFocusChange={(next: ResearchFocus) => go(surfaceFromResearchFocus(surface, next))}
                onBackToAgent={() => showView("agent")}
                onRenameSession={renameResearch}
                onDeleteSession={deleteResearch}
              />
            )}
            {surface.view === "settings" && (
              <SettingsView section={settingsSection} onSectionChange={setSettingsSection} onBack={backFromSettings} />
            )}
          </Suspense>
        </div>
      </main>

      {/* 右侧文件预览面板 —— demo cfp-* 视觉，保留 FilePreviewPanel 内容与关闭回调 */}
      {surface.previewPath && (
        <aside className={`cfp-panel${previewMaximized ? " cfp-max" : ""}`}>
          <div className="cfp-hd">
            <span className="cfp-ic"><FileText /></span>
            <span className="cfp-nm">{surface.previewPath.split("/").pop()}</span>
            <div className="cfp-acts">
              <button
                className="cfp-ab"
                type="button"
                data-tip={previewMaximized ? "还原窗口" : "放大打开"}
                aria-label={previewMaximized ? "还原窗口" : "放大打开"}
                onClick={() => setPreviewMaximized((v) => !v)}
              >{previewMaximized ? <Minimize2 /> : <Maximize2 />}</button>
              <button className="cfp-ab" type="button" data-tip="复制路径" aria-label="复制路径" data-track-id="preview.path.copy" data-track-zone="preview" onClick={() => { navigator.clipboard?.writeText(surface.previewPath ?? ""); toast.success("已复制"); }}><Copy /></button>
              <a
                className="cfp-ab"
                href={`/api/files/raw?path=${encodeURIComponent(surface.previewPath ?? "")}&download=1`}
                download={surface.previewPath?.split("/").pop()}
                data-tip="下载文件"
                aria-label="下载文件"
              ><Download /></a>
            </div>
            <button className="cfp-x" type="button" data-tip="收起" aria-label="收起" data-track-id="preview.close" data-track-zone="preview" onClick={() => go(closePreview(surface))}><PanelRightClose /></button>
          </div>
          <div className="cfp-body">
            <FilePreviewPanel filePath={surface.previewPath} onClose={() => go(closePreview(surface))} />
          </div>
        </aside>
      )}

      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} workspaceRoots={workspaceRoots} defaultBrowsePath={workspaceRoots[0]} />
      <ConfirmDialog state={confirm.state} onClose={confirm.close} />
    </div>
  );
}
