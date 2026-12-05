"use client";

import { useMemo, useState, useCallback, useEffect, useRef, type CSSProperties } from "react";
import { seedDeepResearch } from "@/lib/demo-seed";
import { nextResearchName } from "@/lib/agent/session-title";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";
import { useRouter, useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { CREDIT_LIMIT_LABEL, CREDIT_SUPPORT_URL } from "@/lib/billing/client-notice";
import { Zap, FileText, ArrowLeft, Pencil, Trash2, Plus } from "lucide-react";
import { CreateWorkspaceDialog } from "@/components/workspaces/create-workspace-dialog";
import { AgentPanel } from "@/components/agent/agent-panel";
import { DeepResearchPanel } from "@/components/deep-research/deep-research-panel";
import { resolveWorkspacePreviewPath } from "@/lib/shell/conclusion-files";
import { WorkspaceFileSidebar } from "@/components/preview/workspace-file-sidebar";
import { useWorkspaces } from "@/lib/hooks/use-workspaces";
import { useAgentSessions } from "@/lib/hooks/use-agent-sessions";
import { useDeepResearchSessions } from "@/lib/hooks/use-deep-research";
import type { DeepResearchSession } from "@/lib/deep-research/types";
import {
  buildWorkspaceHref, closePreview, openPreview, parseShellSurface,
  researchFocusOf, surfaceFromResearchFocus,
  type ResearchFocus, type ShellSurface, type ShellView,
} from "@/lib/shell/surface";
import type { Workspace } from "@/types";
import { logoutThroughIdentityProvider } from "@/lib/auth/logout-client";
import { LibraryView } from "./library-view";
import { SettingsView, type SettingsSection } from "./settings-view";
import { SkillsView } from "./skills-view";
import { WorkspaceRail } from "./workspace-rail";
import { SidebarResizeHandle, type SidebarSide } from "./sidebar-resize-handle";

interface WorkspaceScreenProps {
  workspace: Workspace;
  workspaceRoots: string[];
}

export function WorkspaceScreen({ workspace, workspaceRoots }: WorkspaceScreenProps) {
  const t = useTranslations("shell");
  const router = useRouter();
  const searchParams = useSearchParams();
  const surface = useMemo(() => parseShellSurface(searchParams), [searchParams]);
  const showingLibrary = surface.view === "library";
  const [visitedLibraryWorkspace, setVisitedLibraryWorkspace] = useState<string | null>(null);
  useEffect(() => {
    if (showingLibrary) setVisitedLibraryWorkspace(workspace.id);
  }, [showingLibrary, workspace.id]);

  // 当前空间名用本地 state 覆盖服务端 prop：重命名成功后即时更新左栏，
  // 不必等 router.refresh() 或手动刷新页面。
  const workspaceContainer = useRef<HTMLDivElement>(null);
  const [sidebarWidths, setSidebarWidths] = useState<Partial<Record<SidebarSide, number>>>({});
  const resizeSidebar = useCallback((side: SidebarSide, width: number) => {
    const [minimum, maximum] = side === "left" ? [150, 420] : [260, 800];
    const limit = workspaceContainer.current ? workspaceContainer.current.clientWidth : maximum;
    const bounded = Math.round(Math.max(minimum, Math.min(maximum, limit, width)));
    setSidebarWidths((current) => current[side] === bounded ? current : { ...current, [side]: bounded });
  }, []);
  const sidebarStyle = {
    "--workspace-rail-user": sidebarWidths.left === undefined ? undefined : `${sidebarWidths.left}px`,
    "--workspace-preview-user": sidebarWidths.right === undefined ? undefined : `${sidebarWidths.right}px`,
  } as CSSProperties;
  const [currentName, setCurrentName] = useState(workspace.name);
  useEffect(() => { setCurrentName(workspace.name); }, [workspace.id, workspace.name]);
  const { workspaces, mutate: mutateWorkspaces } = useWorkspaces();
  const { scope, ready, isAuthDisabled } = useStorageScope();
  const {
    sessions,
    activeSessionId,
    setActiveSessionId,
    createSession,
    closeSession,
    renameSession,
    hydrated,
  } = useAgentSessions(workspace.id);
  const {
    sessions: researchSessions,
    isLoading: researchLoading,
    mutate: mutateResearchSessions,
  } = useDeepResearchSessions(workspace.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [seedInput, setSeedInput] = useState<string | null>(null);
  const consumeSeed = useCallback(() => setSeedInput(null), []);

  // 旧数据迁移已提前到 useStorageScope 内同步完成（必须在会话渲染期初始化之前）。

  // 本地验证：仅单用户演示模式（未登录）灌入演示 Deep Research 会话。
  // 登录账号下不再注入演示会话，保证新账号是空的。
  useEffect(() => {
    if (isAuthDisabled && scope) void seedDeepResearch(scope, workspace.id);
  }, [isAuthDisabled, scope, workspace.id]);

  // 登录账号首次进入：Deep Research 列表为空时自动建一个默认新研究，
  // 与 Agent 侧「永远有一个任务」的体验保持一致。用本地标记避免重复创建。
  useEffect(() => {
    if (isAuthDisabled || !scope || researchLoading) return;
    if (researchSessions && researchSessions.length > 0) return;
    const key = scopeKey(scope, `innoscale:research-seeded:${workspace.id}`);
    try {
      if (localStorage.getItem(key)) return;
      localStorage.setItem(key, "1");
    } catch { return; }
    void (async () => {
      try {
        const res = await fetch("/api/deep-research/sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ workspaceId: workspace.id, title: "新研究" }),
        });
        if (!res.ok) throw new Error("create failed");
        await mutateResearchSessions();
      } catch {
        try { localStorage.removeItem(key); } catch { /* ignore */ }
      }
    })();
  }, [isAuthDisabled, scope, workspace.id, researchLoading, researchSessions, mutateResearchSessions]);
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? sessions[0];

  const go = (next: ShellSurface) => router.replace(buildWorkspaceHref(workspace.id, next), { scroll: false });
  // AgentMessage 做了记忆化，传给它的回调必须稳定，否则每次流式 chunk
  // 都会因为 props 引用变化而让整段历史消息重新渲染。
  const goRef = useRef(go);
  goRef.current = go;
  const surfaceRef = useRef(surface);
  surfaceRef.current = surface;
  const openFileInPreview = useCallback((path: string) => {
    goRef.current(openPreview(surfaceRef.current, resolveWorkspacePreviewPath(workspace.folderPath, path)));
  }, [workspace.folderPath]);
  const showView = (view: ShellView) => go({ ...surface, view, previewPath: view === "agent" ? surface.previewPath : null });
  const settingsReturnRef = useRef<ShellSurface | null>(null);
  const settingsReturnKey = scopeKey(scope ?? "anonymous", `innoscale:settings-return:${workspace.id}`);

  // 设置页来源需可跨刷新保留，否则直接打开设置页时只能回默认对话页。
  // nonce 让从账号菜单重复点同一个分页时也能重新挂载、切到目标分页。
  const [settingsHint, setSettingsHint] = useState<{ section: SettingsSection; nonce: number }>({ section: "account", nonce: 0 });
  const openSettings = (section: SettingsSection = "account") => {
    setSettingsHint((prev) => ({ section, nonce: prev.nonce + 1 }));
    settingsReturnRef.current = surface;
    try { sessionStorage.setItem(settingsReturnKey, JSON.stringify(surface)); } catch { /* 隐私模式下忽略 */ }
    router.push(buildWorkspaceHref(workspace.id, { ...surface, view: "settings", previewPath: null }), { scroll: false });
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

  /* 重命名不再用浏览器原生 prompt：对话/研究在顶栏就地编辑，空间名用同款弹窗。 */
  type RenameTarget = { kind: "agent" | "research" | "workspace"; id: string; value: string };
  const [renameTarget, setRenameTarget] = useState<RenameTarget | null>(null);
  const [renameInput, setRenameInput] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    danger?: boolean;
    onConfirm: () => void;
  } | null>(null);

  const startRename = (target: RenameTarget) => {
    setRenameTarget(target);
    setRenameInput(target.value);
    window.setTimeout(() => renameInputRef.current?.select(), 0);
  };

  const commitRename = async () => {
    if (!renameTarget) return;
    const name = renameInput.trim();
    if (!name) { toast.error("名称不能为空"); return; }
    const target = renameTarget;
    // 同一模块下不允许重名：空间之间、Agent 之间、Deep Research 之间各自唯一。
    // 精确匹配（含大小写与空格差异视为不同），排除正在改名的自身。
    const siblings =
      target.kind === "workspace" ? workspaces.map((w) => ({ id: w.id, name: w.name })) :
      target.kind === "agent" ? sessions.map((s) => ({ id: s.id, name: s.name })) :
      researchSessions.map((s) => ({ id: s.id, name: s.title }));
    if (siblings.some((s) => s.id !== target.id && s.name === name)) {
      const label = target.kind === "workspace" ? "空间" : target.kind === "agent" ? "对话任务" : "深度研究任务";
      toast.error(`${label}「${name}」已存在，请换一个名字`);
      return;
    }
    setRenameTarget(null);
    try {
      if (target.kind === "agent") {
        await renameSession(target.id, name);
      } else if (target.kind === "research") {
        const res = await fetch(`/api/deep-research/sessions/${target.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: name }),
        });
        if (!res.ok) throw new Error("rename failed");
        await mutateResearchSessions();
      } else {
        const res = await fetch(`/api/workspaces/${target.id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        if (!res.ok) throw new Error("rename failed");
        // 立即更新本地显示名，左栏无需刷新即生效。
        setCurrentName(name);
        await Promise.all([mutateWorkspaces(), router.refresh()]);
      }
      toast.success(t("renamed"));
    } catch {
      toast.error(t("renameFailed"));
    }
  };

  const handleRenameResearch = (session: DeepResearchSession) =>
    startRename({ kind: "research", id: session.id, value: session.title });

  const handleDeleteResearch = (session: DeepResearchSession) => {
    setConfirmDialog({
      title: "删除深度研究",
      message: `确定删除「${session.title}」？该研究及其产物会被一并删除。`,
      danger: true,
      onConfirm: () => {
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
      },
    });
  };

  // 账号菜单里的退出登录：成功后会跳到登录页/IdP，失败留在原地提示。
  const [logoutPending, setLogoutPending] = useState(false);
  const handleLogout = () => {
    if (logoutPending) return;
    setLogoutPending(true);
    void logoutThroughIdentityProvider().catch((error) => {
      toast.error(error instanceof Error ? error.message : "退出登录失败");
      setLogoutPending(false);
    });
  };

  const inResearchIntake = surface.view === "research" && focus.intake;
  const activeResearch = researchSessions.find((s) => s.id === surface.researchSessionId) ?? null;
  const [restoredTitle, setRestoredTitle] = useState<{ id: string; savedName: string; fullName: string } | null>(null);
  const agentTitle = activeSession && restoredTitle?.id === activeSession.id && restoredTitle.savedName === activeSession.name
    ? restoredTitle.fullName
    : activeSession?.name;
  const headerTitle =
    inResearchIntake ? "新建深度研究" :
    surface.view === "agent" ? (agentTitle ?? t("agentGroup")) :
    surface.view === "research" ? (activeResearch?.title ?? "") :
    surface.view === "skills" ? "技能库" :
    surface.view === "library" ? "文献库" :
    surface.view === "settings" ? "设置" : "";

  return (
    <div ref={workspaceContainer} style={sidebarStyle} className={`app workspace-resizable${surface.previewPath ? " cf-open" : ""}${surface.view === "settings" ? " app-settings" : ""}`}>
      <WorkspaceRail
        workspaces={workspaces}
        current={{ ...workspace, name: currentName }}
        sessions={sessions}
        activeSessionId={activeSession?.id ?? ""}
        researchSessions={researchSessions}
        activeResearchId={surface.researchSessionId}
        researchActive={surface.view === "research"}
        menuOpen={menuOpen}
        onToggleMenu={() => setMenuOpen((open) => !open)}
        onCloseMenu={() => setMenuOpen(false)}
        onBrand={() => router.push("/")}
        onSelectWorkspace={(workspaceId) => router.push(`/workspace/${workspaceId}`)}
        onCreateWorkspace={() => { setMenuOpen(false); setCreateOpen(true); }}
        onRenameWorkspace={() => {
          setMenuOpen(false);
          startRename({ kind: "workspace", id: workspace.id, value: workspace.name });
        }}
        onSelectSession={(sessionId) => { setActiveSessionId(sessionId); go({ ...surface, view: "agent", previewPath: null }); }}
        onRenameSession={(session) => startRename({ kind: "agent", id: session.id, value: session.name })}
        onDeleteSession={(session) => {
          if (sessions.length <= 1) { toast.error(t("keepOneSession")); return; }
          setConfirmDialog({
            title: "删除对话任务",
            message: `确定删除「${session.name}」？删除后无法恢复。`,
            danger: true,
            onConfirm: () => {
              void closeSession(session.id);
              go(closePreview({ ...surface, view: "agent" }));
              toast.success(t("deleted"));
            },
          });
        }}
        onCreateSession={() => {
          void (async () => {
            const created = await createSession();
            setActiveSessionId(created.id);
            go({ ...surface, view: "agent", previewPath: null });
            toast.success(t("sessionCreated"));
          })();
        }}
        onSelectResearch={(sessionId) => go(surfaceFromResearchFocus(surface, { sessionId, intake: false }))}
        onCreateResearch={() => {
          // 点「+」先在左栏建一个空任务（新研究 / 新研究N），右侧表单再补全标题与内容。
          void (async () => {
            const title = nextResearchName(researchSessions.map((session) => session.title));
            try {
              const res = await fetch("/api/deep-research/sessions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ workspaceId: workspace.id, title }),
              });
              if (res.status === 402) {
                const supportUrl = CREDIT_SUPPORT_URL;
                toast.error(CREDIT_LIMIT_LABEL, {
                  action: supportUrl ? {
                    label: "联系产品团队",
                    onClick: () => window.location.assign(supportUrl),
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
          })();
        }}
        onRenameResearch={(session) => { void handleRenameResearch(session); }}
        onDeleteResearch={(session) => { void handleDeleteResearch(session); }}
        onOpenSettings={openSettings}
        settingsActive={surface.view === "settings"}
        onLogout={handleLogout}
        logoutPending={logoutPending}
      />

      {surface.view !== "settings" && <SidebarResizeHandle side="left" container={workspaceContainer} onResize={resizeSidebar} />}
      {surface.previewPath && <SidebarResizeHandle side="right" container={workspaceContainer} onResize={resizeSidebar} />}
      <main className="mid">
        {/* 对话 / 深度研究会话页共用同一条顶栏：左任务名+重命名+删除，右技能库+文献库。 */}
        {!inResearchIntake && (
        <header className={`midhd${surface.view === "library" ? " midhd-library" : ""}`}>
          <div className="hdwrap">
            {(surface.view === "skills" || surface.view === "library") && (
              <button className="navback" type="button" data-tip="回到对话" aria-label="返回主对话" title="返回主对话" onClick={() => showView("agent")}>
                <ArrowLeft />
              </button>
            )}
            {renameTarget && (
              (surface.view === "agent" && renameTarget.kind === "agent" && renameTarget.id === activeSession?.id) ||
              (surface.view === "research" && renameTarget.kind === "research" && renameTarget.id === activeResearch?.id)
            ) ? (
              <div className="hd-rename">
                <input
                  ref={renameInputRef}
                  value={renameInput}
                  onChange={(e) => setRenameInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") { e.preventDefault(); void commitRename(); }
                    if (e.key === "Escape") setRenameTarget(null);
                  }}
                  aria-label="新的名称"
                />
                <button type="button" className="hd-rename-ok" title="保存" onClick={() => void commitRename()}>✓</button>
                <button type="button" className="hd-rename-cancel" title="取消" onClick={() => setRenameTarget(null)}>✕</button>
              </div>
            ) : (
              <span className="mtitle" title={headerTitle}>{headerTitle}</span>
            )}
            {surface.view === "agent" && activeSession && (
              <div className="hd-acts">
                <button
                  type="button"
                  className="hd-act"
                  title="重命名当前对话"
                  onClick={() => startRename({ kind: "agent", id: activeSession.id, value: activeSession.name })}
                >
                  <Pencil />重命名
                </button>
                <button
                  type="button"
                  className="hd-act hd-act-danger"
                  title="删除当前对话"
                  onClick={() => {
                    if (sessions.length <= 1) { toast.error(t("keepOneSession")); return; }
                    setConfirmDialog({
                      title: "删除对话任务",
                      message: `确定删除「${activeSession.name}」？删除后无法恢复。`,
                      danger: true,
                      onConfirm: () => {
                        void closeSession(activeSession.id);
                        go(closePreview({ ...surface, view: "agent" }));
                        toast.success(t("deleted"));
                      },
                    });
                  }}
                >
                  <Trash2 />删除
                </button>
              </div>
            )}
            {surface.view === "research" && activeResearch && (
              <div className="hd-acts">
                <button type="button" className="hd-act" title="重命名当前研究" onClick={() => handleRenameResearch(activeResearch)}>
                  <Pencil />重命名
                </button>
                <button type="button" className="hd-act hd-act-danger" title="删除当前研究" onClick={() => handleDeleteResearch(activeResearch)}>
                  <Trash2 />删除
                </button>
              </div>
            )}
            {(surface.view === "agent" || surface.view === "research") && (
              <div className="tabs">
                <button className="pill" type="button" onClick={() => showView("skills")}>
                  <Zap /><span>技能库</span>
                </button>
                <button className="pill" type="button" onClick={() => showView("library")}>
                  <FileText /><span>文献库</span>
                </button>
              </div>
            )}
          </div>
        </header>
        )}

        <div className="viewbody">
          {surface.view === "agent" && !hydrated && (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">加载对话…</div>
          )}
          {surface.view === "agent" && hydrated && activeSession && (
            <AgentPanel
              // Each session must own its chat instance. Without a key React
              // reuses the same AgentPanel, so the in-flight stream of one
              // session renders into another session's transcript.
              key={activeSession.id}
              presentation="shell"
              workspaceId={workspace.id}
              workspaceName={workspace.name}
              folderPath={workspace.folderPath}
              sessionId={activeSession.id}
              sessionName={activeSession.name}
              sessionCreatedAt={activeSession.createdAt}
              seedInput={seedInput}
              onSeedInputConsumed={consumeSeed}
              onOpenFile={openFileInPreview}
              onRestoreHeaderTitle={setRestoredTitle}
              onFirstUserMessage={(title) => {
                if (activeSession && title) void renameSession(activeSession.id, title);
              }}
              onNewSession={() => {
                void (async () => {
                  const created = await createSession();
                  setActiveSessionId(created.id);
                  go({ ...surface, view: "agent", previewPath: null });
                })();
              }}
            />
          )}
          {surface.view === "skills" && <SkillsView workspaceId={workspace.id} />}
          {/* 文献库常驻挂载：讨论/研究构思是长任务流，切换视图时若卸载组件会丢失
              进行中的流与结果。按 workspace 缓存，切走后仅隐藏不卸载。 */}
          {(showingLibrary || visitedLibraryWorkspace === workspace.id) && (
            <div key={workspace.id} style={{ display: showingLibrary ? "contents" : "none" }}>
              <LibraryView />
            </div>
          )}
          {surface.view === "research" && (
            <DeepResearchPanel
              workspaceId={workspace.id}
              focus={focus}
              onFocusChange={(next: ResearchFocus) => go(surfaceFromResearchFocus(surface, next))}
              onBackToAgent={() => showView("agent")}
              onRenameSession={(session) => { void handleRenameResearch(session); }}
              onDeleteSession={(session) => { void handleDeleteResearch(session); }}
            />
          )}
          {surface.view === "settings" && (
            <SettingsView
              key={settingsHint.nonce}
              initialSection={settingsHint.section}
              onBack={backFromSettings}
            />
          )}
        </div>
      </main>

      <WorkspaceFileSidebar
        key={workspace.id}
        activePath={surface.previewPath}
        onSelect={path => go(path ? openPreview(surface, path) : closePreview(surface))}
        workspaceHref={buildWorkspaceHref(workspace.id, surface)}
      />

      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} workspaceRoots={workspaceRoots} defaultBrowsePath={workspaceRoots[0]} />

      {/* 空间重命名：与应用同款弹窗，替代浏览器 prompt */}
      {renameTarget?.kind === "workspace" && (
        <div className="app-dialog-backdrop" onMouseDown={() => setRenameTarget(null)}>
          <div className="app-dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
            <h3 className="app-dialog-title">重命名空间</h3>
            <label className="app-dialog-label" htmlFor="workspace-rename-input">新的空间名称</label>
            <input
              id="workspace-rename-input"
              ref={renameInputRef}
              className="app-dialog-input"
              value={renameInput}
              onChange={(e) => setRenameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); void commitRename(); }
                if (e.key === "Escape") setRenameTarget(null);
              }}
              autoFocus
            />
            <div className="app-dialog-actions">
              <button type="button" className="app-dialog-btn" onClick={() => setRenameTarget(null)}>取消</button>
              <button type="button" className="app-dialog-btn primary" onClick={() => void commitRename()}>确定</button>
            </div>
          </div>
        </div>
      )}

      {/* 删除二次确认：与应用同款弹窗，替代浏览器 confirm */}
      {confirmDialog && (
        <div className="app-dialog-backdrop" onMouseDown={() => setConfirmDialog(null)}>
          <div className="app-dialog" role="alertdialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
            <h3 className="app-dialog-title">{confirmDialog.title}</h3>
            <p className="app-dialog-message">{confirmDialog.message}</p>
            <div className="app-dialog-actions">
              <button type="button" className="app-dialog-btn" onClick={() => setConfirmDialog(null)}>取消</button>
              <button
                type="button"
                className={`app-dialog-btn primary${confirmDialog.danger ? " danger" : ""}`}
                onClick={() => { const fn = confirmDialog.onConfirm; setConfirmDialog(null); fn(); }}
              >
                删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
