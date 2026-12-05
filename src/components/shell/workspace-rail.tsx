"use client";

import Link from "next/link";
import { Shield } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ArrowLeftRight, ChevronDown, ChevronRight, ChevronUp, Folder, Plus, Sun, MoreHorizontal, Pencil, LogOut, UserRound, UsersRound, Check, MessagesSquare, FlaskConical, MessageSquareText, FileText } from "lucide-react";
import type { AgentSession } from "@/lib/hooks/use-agent-sessions";
import type { DeepResearchSession } from "@/lib/deep-research/types";
import { isCompletedSessionStatus } from "@/lib/deep-research/session-status";
import { useAuthUser } from "@/lib/hooks/use-auth";
import type { Workspace } from "@/types";
import { BRAND_LOGO } from "@/components/auth/auth-shell";
import { SETTINGS_SECTIONS, type SettingsSection } from "./settings-nav";

interface WorkspaceRailProps {
  workspaces: Workspace[];
  current: Workspace;
  sessions: AgentSession[];
  activeSessionId: string;
  researchSessions: DeepResearchSession[];
  activeResearchId: string | null;
  researchActive: boolean;
  menuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onBrand: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onCreateWorkspace: () => void;
  onRenameWorkspace: () => void;
  onSelectSession: (sessionId: string) => void;
  onRenameSession: (session: AgentSession) => void;
  onDeleteSession: (session: AgentSession) => void;
  onCreateSession: () => void;
  onSelectResearch: (sessionId: string) => void;
  onCreateResearch: () => void;
  onRenameResearch: (session: DeepResearchSession) => void;
  onDeleteResearch: (session: DeepResearchSession) => void;
  onOpenSettings: (section?: SettingsSection) => void;
  settingsActive: boolean;
  onLogout: () => void;
  logoutPending?: boolean;
}

export function WorkspaceRail({
  workspaces, current,
  sessions, activeSessionId, researchSessions, activeResearchId,
  researchActive, menuOpen, onToggleMenu, onCloseMenu, onBrand, onSelectWorkspace, onCreateWorkspace, onRenameWorkspace,
  onSelectSession, onRenameSession, onDeleteSession, onCreateSession, onSelectResearch,
  onCreateResearch, onRenameResearch, onDeleteResearch, onOpenSettings, settingsActive,
  onLogout, logoutPending = false,
}: WorkspaceRailProps) {
  const t = useTranslations("shell");
  const { user } = useAuthUser();
  const others = workspaces.filter((workspace) => workspace.id !== current.id);
  type RailMenu = { x: number; y: number; session: AgentSession; kind: "agent" } | { x: number; y: number; session: DeepResearchSession; kind: "research" };
  const [menu, setMenu] = useState<RailMenu | null>(null);
  const [acctOpen, setAcctOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [switchSubOpen, setSwitchSubOpen] = useState(false);
  const [scope, setScope] = useState<"personal" | "team">("personal");
  const acctRef = useRef<HTMLDivElement | null>(null);
  const scopeRef = useRef<HTMLDivElement | null>(null);

  // 个人 / 团队是界面层的空间视图；后端团队仓储尚未接入，先记住用户选择。
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      try {
        if (localStorage.getItem("innoscale:space-scope") === "team") setScope("team");
      } catch { /* 隐私模式下忽略 */ }
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!scopeOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!scopeRef.current?.contains(event.target as Node)) setScopeOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setScopeOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [scopeOpen]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("scroll", close, true);
    return () => { window.removeEventListener("click", close); window.removeEventListener("scroll", close, true); };
  }, [menu]);

  // 账号菜单：点外部 / Esc 收起。用 mousedown 判定，避免与按钮自身的 click 打架。
  useEffect(() => {
    if (!acctOpen) return;
    const onDown = (event: MouseEvent) => {
      if (!acctRef.current?.contains(event.target as Node)) setAcctOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAcctOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [acctOpen]);

  const displayName = user?.name?.trim() || user?.email?.split("@")[0] || "我的账号";
  const initial = (displayName[0] ?? "U").toUpperCase();
  // 账号页上传的头像同步到左栏两处；未上传则回退到首字母圆圈。
  const avatarNode = user?.avatar ? (
    <img className="railacct-img" src={user.avatar} alt="" />
  ) : (
    initial
  );

  return (
    <aside className="rail">
      {/* 品牌 —— InnoScale */}
      <button type="button" onClick={onBrand} className="brand" aria-label="返回对话">
        <span className="mk" style={{ backgroundImage: `url("${BRAND_LOGO}")`, backgroundRepeat: "no-repeat" }} aria-hidden="true" />
        <span className="nm">InnoScale</span>
      </button>

      {/* 项目空间：标题 + 个人/团队切换 + 当前空间文件夹行 */}
      <div className="pspace">
        <div className="pspace-headrow">
          <span className="pspace-caption">项目空间</span>
          <div className="pspace-scope" ref={scopeRef}>
            <button
              type="button"
              className={`pspace-scope-btn${scopeOpen ? " on" : ""}`}
              aria-expanded={scopeOpen}
              onClick={() => setScopeOpen((open) => !open)}
            >
              {scope === "personal" ? "个人" : "团队"}
              <ChevronDown className="pspace-scope-arw" />
            </button>
            {scopeOpen && (
              <div className="sp-drop">
                <div className="sp-drop-hd">空间类型</div>
                <button
                  type="button"
                  className={`sp-drop-item${scope === "personal" ? " on" : ""}`}
                  onClick={() => {
                    setScope("personal");
                    try { localStorage.setItem("innoscale:space-scope", "personal"); } catch { /* ignore */ }
                    setScopeOpen(false);
                  }}
                >
                  <UserRound />
                  <span className="flex-1">个人空间<span className="sp-drop-sub">Free · 个人工作区</span></span>
                  {scope === "personal" && <Check className="h-3.5 w-3.5" />}
                </button>
                <div className="sp-drop-item sp-drop-item-disabled" aria-disabled="true">
                  <UsersRound />
                  <span className="flex-1">团队空间<span className="sp-drop-sub">即将开放</span></span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="pspace-head">
          <div
          className="p21-top"
          onMouseLeave={() => {
            setSwitchSubOpen(false);
            if (menuOpen) onCloseMenu();
          }}
        >
            <button className="pspace-name" type="button" aria-expanded={menuOpen} onClick={onToggleMenu}>
              <Folder className="pspace-folder" />
              <span className="pspace-nm">{current.name}</span>
              <ChevronDown className="pspace-arrow" />
            </button>
            {menuOpen && (
              <div className="p21-drop">
                {/* 仅当存在其它空间时才展示「切换空间」，否则下方两项上移 */}
                {others.length > 0 && (
                  <button
                    type="button"
                    className={`p21-mi-space${switchSubOpen ? " open" : ""}`}
                    onMouseEnter={() => setSwitchSubOpen(true)}
                    onClick={() => setSwitchSubOpen((v) => !v)}
                  >
                    <ArrowLeftRight className="p21-mi-ico" />
                    <span className="p21-mi-text">{t("switchWorkspace")}</span>
                    <ChevronRight className="p21-mi-caret" />
                  </button>
                )}
                <button
                  type="button"
                  className="p21-mi-space"
                  onMouseEnter={() => setSwitchSubOpen(false)}
                  onClick={onRenameWorkspace}
                >
                  <Pencil className="p21-mi-ico" />
                  <span className="p21-mi-text">{t("rename")}</span>
                </button>
                <button
                  type="button"
                  className="p21-mi-space"
                  onMouseEnter={() => setSwitchSubOpen(false)}
                  onClick={onCreateWorkspace}
                >
                  <Plus className="p21-mi-ico" />
                  <span className="p21-mi-text">{t("newWorkspace")}</span>
                </button>
                {switchSubOpen && (
                  <div className="p21-subdrop" onClick={(e) => e.stopPropagation()}>
                    {others.length === 0 && <div className="p21-subempty">{t("noOtherWorkspace")}</div>}
                    {others.map((workspace) => (
                      <button key={workspace.id} type="button" className="p21-subitem" onClick={() => onSelectWorkspace(workspace.id)}>
                        <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
                        {workspace.id === current.id && <Check className="h-3.5 w-3.5" />}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

          {/* 科研任务：对话 / 深度研究并列为两类，各自独立新建与列出任务。 */}
          <div className="rail-group-label">科研任务</div>
          {scope === "team" ? (
            <div className="rail-empty-hint">团队空间即将开放</div>
          ) : (
            <>
              <div className="rail-section">
                <div className="rail-section-hd">
                  <span className="rail-section-title"><MessagesSquare />Agent</span>
                  <button
                    type="button"
                    className="rail-section-add"
                    title="新建对话任务"
                    aria-label="新建对话任务"
                    onClick={onCreateSession}
                  >
                    <Plus />
                  </button>
                </div>
                <div className="pspace-list rail-section-list">
                  {sessions.map((session) => {
                    const selected = !researchActive && session.id === activeSessionId;
                    return (
                      <div key={session.id} className={`p21-t${selected ? " cur" : ""}`} role="button" tabIndex={0}
                        onClick={() => onSelectSession(session.id)}
                        onKeyDown={(e) => { if (e.key === "Enter") onSelectSession(session.id); }}>
                        <MessageSquareText className={`rail-item-ico${selected ? " cur" : ""}`} />
                        <span className="p21-tn">{session.name}</span>
                        <button type="button" className="p21-more" data-act="menu" data-tip="更多"
                          onClick={(e) => { e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, session, kind: "agent" }); }}
                          aria-label="任务更多操作">
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="rail-section rail-section-dr">
                <div className="rail-section-hd">
                  <span className="rail-section-title rail-title-long"><FlaskConical />Deep Research</span>
                  <button
                    type="button"
                    className="rail-section-add"
                    title="新建深度研究"
                    aria-label="新建深度研究"
                    onClick={onCreateResearch}
                  >
                    <Plus />
                  </button>
                </div>
                <div className="pspace-list rail-section-list">
                  {researchSessions.map((session) => {
                    const selected = researchActive && session.id === activeResearchId;
                    const done = isCompletedSessionStatus(session.status);
                    return (
                      <div key={session.id} className={`p21-t dr-item${selected ? " cur" : ""}`} role="button" tabIndex={0}
                        onClick={() => onSelectResearch(session.id)}
                        onKeyDown={(e) => { if (e.key === "Enter") onSelectResearch(session.id); }}>
                        <FileText className={`rail-item-ico research${selected ? " cur" : ""}${done ? " done" : ""}`} />
                        <span className="p21-tn">{session.title}</span>
                        <button type="button" className="p21-more" data-act="menu" data-tip="更多"
                          onClick={(e) => { e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, session, kind: "research" }); }}
                          aria-label="任务更多操作">
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            </>
          )}
      </div>

      {/* 底部账号 —— 头像 + 昵称，点开是账号菜单（设置分页 + 退出登录） */}
      <div className="railft" ref={acctRef}>
        {user ? (
          <>
            {acctOpen && (
              <div className="racct-pop" role="menu" aria-label="账号菜单">
                <div className="racct-hd">
                  <span className="racct-av" aria-hidden="true">{avatarNode}</span>
                  <span className="racct-id">
                    <b>{displayName}</b>
                    <i>{user.email}</i>
                  </span>
                </div>
                <div className="racct-sep" />
                {SETTINGS_SECTIONS.map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    role="menuitem"
                    className="racct-mi"
                    onClick={() => {
                      setAcctOpen(false);
                      onOpenSettings(id);
                    }}
                  >
                    <Icon aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                ))}
                {user.role === "admin" && <Link href="/admin/users" role="menuitem" className="racct-mi">
                  <Shield aria-hidden="true" /><span>用户管理</span>
                </Link>}
                <div className="racct-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="racct-mi racct-out"
                  onClick={() => {
                    setAcctOpen(false);
                    onLogout();
                  }}
                  disabled={logoutPending}
                >
                  <LogOut aria-hidden="true" />
                  <span>{logoutPending ? "正在退出…" : "退出登录"}</span>
                </button>
              </div>
            )}
            <button
              type="button"
              className={`railacct${acctOpen || settingsActive ? " on" : ""}`}
              onClick={() => setAcctOpen((open) => !open)}
              aria-haspopup="menu"
              aria-expanded={acctOpen}
              title={user.email}
            >
              <span className="railacct-av" aria-hidden="true">{avatarNode}</span>
              <span className="railacct-nm">{displayName}</span>
              {acctOpen ? <ChevronUp className="railacct-arw" /> : <ChevronDown className="railacct-arw" />}
            </button>
          </>
        ) : (
          <button type="button" className={`gear${settingsActive ? " on" : ""}`} onClick={() => onOpenSettings()} data-tip="设置" aria-label="设置">
            <Sun className="h-4 w-4" />
            <span className="gearlbl">设置</span>
          </button>
        )}
      </div>

      {/* 任务更多菜单 —— 对齐参考文件 p21-menu */}
      {menu && (
        <div className="p21-menu on" style={{ left: Math.min(menu.x, (typeof window !== "undefined" ? window.innerWidth : 9999) - 140), top: menu.y + 8 }}
          onClick={(e) => e.stopPropagation()} role="menu">
          <button type="button" className="p21-mi" role="menuitem" onClick={() => {
            if (menu.kind === "agent") onRenameSession(menu.session); else onRenameResearch(menu.session);
            setMenu(null);
          }}>重命名</button>
          <button type="button" className="p21-mi danger" role="menuitem" onClick={() => {
            if (menu.kind === "agent") onDeleteSession(menu.session); else onDeleteResearch(menu.session);
            setMenu(null);
          }}>删除任务</button>
        </div>
      )}
    </aside>
  );
}
