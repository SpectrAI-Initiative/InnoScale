import { lazy, Suspense, useMemo, useState, useEffect, useRef } from "react";
import { useSearchParams } from "react-router";
import { seedDeepResearch } from "@/lib/demo-seed";
import { useStorageScope, scopeKey } from "@/lib/hooks/use-storage-scope";
import { useShellRouter } from "@/lib/shell/router";
import { trackButtonClick } from "@/lib/telemetry/client";
import { clearTelemetryWorkspaceContext, setTelemetryWorkspaceContext } from "@/lib/telemetry/context";
import { useTranslations } from "@/i18n";
import { pathAfterWorkspaceDelete } from "@/lib/workspaces/landing";
import { toast } from "sonner";
import { Zap, FileText, Copy, ExternalLink, Share2, PanelRightClose, Eye, Info, ArrowLeft } from "lucide-react";
import { CreateWorkspaceDialog } from "@/components/workspaces/create-workspace-dialog";
import { AgentRuntimeView } from "@/features/agent-runtime/agent-runtime-view";
import { FilePreviewPanel } from "@/components/preview/file-preview-panel";
import { useWorkspaces } from "@/lib/hooks/use-workspaces";
import { useAgentSessions } from "@/lib/hooks/use-agent-sessions";
import { useDeepResearchSessions } from "@/lib/hooks/use-deep-research";
import {
  buildWorkspaceHref, closePreview, parseShellSurface,
  researchFocusOf, surfaceFromResearchFocus,
  type ResearchFocus, type ShellSurface, type ShellView,
} from "@/lib/shell/surface";
import type { Workspace } from "@/types";
import { WorkspaceRail } from "./workspace-rail";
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

export function WorkspaceScreen({ workspace, workspaceRoots }: WorkspaceScreenProps) {
  const t = useTranslations("shell");
  const tHome = useTranslations("home");
  const router = useShellRouter();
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
    hydrated,
    error: sessionsError,
    retry: retrySessions,
  } = useAgentSessions(workspace.id);
  const { sessions: researchSessions, mutate: mutateResearchSessions } = useDeepResearchSessions(workspace.id);
  const [menuOpen, setMenuOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("account");
  const [createOpen, setCreateOpen] = useState(false);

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

  // 旧数据迁移已提前到 useStorageScope 内同步完成（必须在会话渲染期初始化之前）。

  // 本地验证：仅单用户演示模式（未登录）灌入演示 Deep Research 会话。
  // 登录账号下不再注入演示会话，保证新账号是空的。
  useEffect(() => {
    if (isAuthDisabled && scope) void seedDeepResearch(scope, workspace.id);
  }, [isAuthDisabled, scope, workspace.id]);
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? sessions[0];

  useEffect(() => {
    setTelemetryWorkspaceContext({
      workspaceId: workspace.id,
      productSessionId: activeSession?.id ?? "",
      shellView: surface.view,
    });
    return () => clearTelemetryWorkspaceContext();
  }, [workspace.id, activeSession?.id, surface.view]);

  const go = (next: ShellSurface) => router.replace(buildWorkspaceHref(workspace.id, next));
  const newSession = async () => {
    let createdId: string;
    try {
      createdId = (await createSession()).id;
    } catch {
      toast.error(t("sessionCreateFailed"));
      return;
    }
    setActiveSessionId(createdId);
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

  const headerTitle =
    surface.view === "agent" ? (activeSession?.name ?? t("agentGroup")) :
    surface.view === "research" ? (researchSessions.find((i) => i.id === surface.researchSessionId)?.title ?? t("researchGroup")) :
    surface.view === "skills" ? "技能库" :
    surface.view === "library" ? "文献库" :
    surface.view === "settings" ? "设置" : "";

  return (
    <div className={`app${surface.previewPath ? " cf-open" : ""}${surface.view === "settings" ? " app-settings" : ""}`}>
      <WorkspaceRail
        workspaces={workspaces}
        current={workspace}
        sessions={sessions}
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
          const name = window.prompt(t("workspaceRenamePrompt"), workspace.name);
          const nextName = name?.trim();
          if (!nextName) return;
          trackButtonClick("workspace.rename", {
            uiZone: "rail",
            label: t("rename"),
            targetId: workspace.id,
            fromValue: workspace.name,
            toValue: nextName,
          });
          void (async () => {
            try {
              const res = await fetch(`/api/workspaces/${workspace.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: nextName }),
              });
              if (!res.ok) throw new Error("rename failed");
              await mutateWorkspaces();
              toast.success(t("renamed"));
            } catch {
              toast.error(t("renameFailed"));
            }
          })();
        }}
        onDeleteWorkspace={() => {
          setMenuOpen(false);
          if (!confirm(tHome("deleteConfirm"))) return;
          trackButtonClick("workspace.delete", { uiZone: "rail", label: t("delete"), targetId: workspace.id });
          void (async () => {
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
        onSelectSession={(sessionId) => { setActiveSessionId(sessionId); go({ ...surface, view: "agent", previewPath: null }); }}
        onRenameSession={(session) => {
          const name = window.prompt(t("renamePrompt"), session.name);
          const nextName = name?.trim();
          if (!nextName) return;
          trackButtonClick("session.agent.rename", {
            uiZone: "rail",
            label: "重命名",
            targetId: session.id,
            fromValue: session.name,
            toValue: nextName,
          });
          void renameSession(session.id, nextName)
            .then(() => toast.success(t("renamed")))
            .catch(() => toast.error(t("renameFailed")));
        }}
        onDeleteSession={(session) => {
          if (sessions.length <= 1) { toast.error(t("keepOneSession")); return; }
          if (!confirm(t("deleteSession", { name: session.name }))) return;
          trackButtonClick("session.agent.delete", { uiZone: "rail", label: "删除任务", targetId: session.id });
          void closeSession(session.id)
            .then(() => {
              go(closePreview({ ...surface, view: "agent" }));
              toast.success(t("deleted"));
            })
            .catch(() => toast.error(t("deleteFailed")));
        }}
        onCreateSession={() => { void newSession(); }}
        onSelectResearch={(sessionId) => go(surfaceFromResearchFocus(surface, { sessionId, intake: false }))}
        onCreateResearch={() => go(surfaceFromResearchFocus(surface, { sessionId: null, intake: true }))}
        onRenameResearch={(session) => {
          const title = window.prompt(t("renamePrompt"), session.title);
          const nextTitle = title?.trim();
          if (!nextTitle) return;
          trackButtonClick("session.research.rename", {
            uiZone: "rail",
            label: "重命名",
            targetId: session.id,
            fromValue: session.title,
            toValue: nextTitle,
          });
          void (async () => {
            try {
              const res = await fetch(`/api/deep-research/sessions/${session.id}`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ title: nextTitle }),
              });
              if (!res.ok) throw new Error("rename failed");
              await mutateResearchSessions();
              toast.success(t("renamed"));
            } catch {
              toast.error(t("renameFailed"));
            }
          })();
        }}
        onDeleteResearch={(session) => {
          if (!confirm(t("deleteSession", { name: session.title }))) return;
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
        }}
        onOpenSettings={openSettings}
        settingsActive={surface.view === "settings"}
      />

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
          {surface.view === "agent" && !hydrated && (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("loadSessions")}</div>
          )}
          {surface.view === "agent" && hydrated && !activeSession && (
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">{t("noSessions")}</div>
          )}
          {surface.view === "agent" && hydrated && activeSession && (
            <AgentRuntimeView
              workspaceId={workspace.id}
              sessionId={activeSession.id}
              onSelectSession={(sessionId) => { setActiveSessionId(sessionId); go({ ...surface, view: "agent", previewPath: null }); }}
            />
          )}
          <Suspense fallback={<ViewFallback />}>
            {surface.view === "skills" && <SkillsView workspaceId={workspace.id} />}
            {surface.view === "library" && (
              <LibraryView />
            )}
            {surface.view === "research" && (
              <DeepResearchPanel workspaceId={workspace.id} focus={focus} onFocusChange={(next: ResearchFocus) => go(surfaceFromResearchFocus(surface, next))} />
            )}
            {surface.view === "settings" && (
              <SettingsView section={settingsSection} onSectionChange={setSettingsSection} onBack={backFromSettings} />
            )}
          </Suspense>
        </div>
      </main>

      {/* 右侧文件预览面板 —— demo cfp-* 视觉，保留 FilePreviewPanel 内容与关闭回调 */}
      {surface.previewPath && (
        <aside className="cfp-panel">
          <div className="cfp-hd">
            <span className="cfp-ic"><FileText /></span>
            <span className="cfp-nm">{surface.previewPath.split("/").pop()}</span>
            <div className="cfp-acts">
              <button className="cfp-ab" type="button" data-tip="复制路径" aria-label="复制路径" data-track-id="preview.path.copy" data-track-zone="preview" onClick={() => { navigator.clipboard?.writeText(surface.previewPath ?? ""); toast.success("已复制"); }}><Copy /></button>
              <button className="cfp-ab" type="button" data-tip="打开原文件" aria-label="打开原文件" data-track-id="preview.file.open" data-track-zone="preview"><ExternalLink /></button>
              <button className="cfp-ab" type="button" data-tip="分享" aria-label="分享" data-track-id="preview.share" data-track-zone="preview" onClick={() => toast("分享：演示版未接入")}><Share2 /></button>
            </div>
            <button className="cfp-x" type="button" data-tip="收起" aria-label="收起" data-track-id="preview.close" data-track-zone="preview" onClick={() => go(closePreview(surface))}><PanelRightClose /></button>
          </div>
          <div className="cfp-tabs">
            <button className="cfp-tab on" type="button" data-tip="查看渲染后的文档"><Eye />预览</button>
            <button className="cfp-tab" type="button" data-tip="查看文件名、格式与操作说明"><Info />信息</button>
          </div>
          <div className="cfp-body">
            <FilePreviewPanel filePath={surface.previewPath} onClose={() => go(closePreview(surface))} />
          </div>
        </aside>
      )}

      <CreateWorkspaceDialog open={createOpen} onOpenChange={setCreateOpen} workspaceRoots={workspaceRoots} defaultBrowsePath={workspaceRoots[0]} />
    </div>
  );
}
