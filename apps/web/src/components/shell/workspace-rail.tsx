import { useDeferredValue, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Link } from "react-router";
import { useTranslations } from "@/i18n";
import { toast } from "sonner";
import {
  ArrowLeftRight, ChevronDown, ChevronRight, ChevronUp, Folder, Plus, Sun,
  MoreHorizontal, Pencil, Trash2, LogOut, UserRound, UsersRound, Check, Shield,
  MessagesSquare, FlaskConical, MessageSquareText, FileText, Search, X,
} from "lucide-react";
import type { AgentSession } from "@/lib/hooks/use-agent-sessions";
import type { DeepResearchSession } from "@/lib/deep-research/types";
import { isCompletedSessionStatus } from "@/lib/deep-research/session-status";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { logoutThroughIdentityProvider } from "@/lib/auth/logout-client";
import type { Workspace } from "@/types";
import type { DisplayHostState } from "@/features/agent-runtime/host-copy";
import { HostDot } from "@/features/agent-runtime/host-capsule";
import { SETTINGS_SECTIONS, type SettingsSection } from "./settings-nav";

interface WorkspaceRailProps {
  workspaces: Workspace[];
  current: Workspace;
  sessions: AgentSession[];
  sessionsHydrated?: boolean;
  creatingSession?: boolean;
  /** Host state of each conversation (运行中 / 排队中 / 待命中 / 已休眠 …), when the control plane has a broker. */
  hostStateOf?: (sessionId: string) => DisplayHostState;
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
  onDeleteWorkspace: () => void;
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
}

export function WorkspaceRail({
  workspaces, current,
  sessions, sessionsHydrated = true, creatingSession = false, hostStateOf, activeSessionId, researchSessions, activeResearchId,
  researchActive, menuOpen, onToggleMenu, onCloseMenu, onBrand, onSelectWorkspace, onCreateWorkspace, onRenameWorkspace, onDeleteWorkspace,
  onSelectSession, onRenameSession, onDeleteSession, onCreateSession, onSelectResearch,
  onCreateResearch, onRenameResearch, onDeleteResearch, onOpenSettings, settingsActive,
}: WorkspaceRailProps) {
  const t = useTranslations("shell");
  const { user } = useAuthUser();
  const others = workspaces.filter((workspace) => workspace.id !== current.id);
  type RailMenu = { x: number; y: number; session: AgentSession; kind: "agent" } | { x: number; y: number; session: DeepResearchSession; kind: "research" };
  const [menu, setMenu] = useState<RailMenu | null>(null);
  const [acctOpen, setAcctOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeAnchor, setScopeAnchor] = useState<{ left: number; top: number } | null>(null);
  const [switchSubOpen, setSwitchSubOpen] = useState(false);
  const [scope, setScope] = useState<"personal" | "team">("personal");
  const [logoutPending, setLogoutPending] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const deferredQuery = useDeferredValue(sessionQuery);
  const railRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const acctRef = useRef<HTMLDivElement | null>(null);
  const scopeRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSessionQuery("");
    setSearchOpen(false);
  }, [current.id]);

  const showSearchBox = searchOpen || sessions.length >= 8 || sessionQuery.length > 0;
  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const filteredSessions = useMemo(
    () => (normalizedQuery
      ? sessions.filter((s) => s.name.toLowerCase().includes(normalizedQuery))
      : sessions),
    [sessions, normalizedQuery],
  );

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
    // Only close the context menu when scrolling inside the rail itself;
    // chat streaming auto-scroll in the main pane must never dismiss it (U75).
    const onScroll = (event: Event) => {
      if (railRef.current?.contains(event.target as Node)) setMenu(null);
    };
    window.addEventListener("click", close);
    window.addEventListener("scroll", onScroll, true);
    return () => { window.removeEventListener("click", close); window.removeEventListener("scroll", onScroll, true); };
  }, [menu]);

  // Keep the active session visible when a new session is appended to a long list.
  useEffect(() => {
    if (!activeSessionId || researchActive) return;
    const cur = railRef.current?.querySelector<HTMLElement>(".rail-section:not(.rail-section-dr) .p21-t.cur");
    if (cur && typeof cur.scrollIntoView === "function") {
      cur.scrollIntoView({ block: "nearest" });
    }
  }, [activeSessionId, researchActive, sessions.length]);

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

  const logout = () => {
    setLogoutPending(true);
    void logoutThroughIdentityProvider().catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : t("logoutFailed"));
      setLogoutPending(false);
    });
  };

  return (
    <aside className="rail" ref={railRef}>
      <button type="button" onClick={onBrand} className="brand" aria-label="返回对话">
        <span className="mk" aria-hidden="true" />
        <span className="nm">InnoScale</span>
      </button>

      <div className={`pspace${scopeOpen ? " pspace-scope-open" : ""}`}>
        <div className="pspace-headrow">
          <span className="pspace-caption">项目空间</span>
          <div className="pspace-scope" ref={scopeRef}>
            <button
              type="button"
              className={`pspace-scope-btn${scopeOpen ? " on" : ""}`}
              aria-expanded={scopeOpen}
              onClick={() => {
                if (!scopeOpen) {
                  const btn = scopeRef.current?.querySelector<HTMLElement>(".pspace-scope-btn");
                  const r = btn?.getBoundingClientRect();
                  if (r) setScopeAnchor({ left: Math.max(12, r.right - 204), top: r.bottom + 6 });
                }
                setScopeOpen((open) => !open);
              }}
            >
              {scope === "personal" ? "个人" : "团队"}
              <ChevronDown className="pspace-scope-arw" />
            </button>
            {scopeOpen && (
              <div
                className="sp-drop"
                style={scopeAnchor ? ({ "--sp-left": `${scopeAnchor.left}px`, "--sp-top": `${scopeAnchor.top}px` } as CSSProperties) : undefined}
              >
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
                {others.length > 0 && (
                  <button
                    type="button"
                    className={`p21-mi-space${switchSubOpen ? " open" : ""}`}
                    onMouseEnter={() => setSwitchSubOpen(true)}
                    onClick={() => setSwitchSubOpen((open) => !open)}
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
                <button
                  type="button"
                  className="p21-mi-space p21-ddel"
                  onMouseEnter={() => setSwitchSubOpen(false)}
                  onClick={onDeleteWorkspace}
                >
                  <Trash2 className="p21-mi-ico" />
                  <span className="p21-mi-text">{t("delete")}</span>
                </button>
                {switchSubOpen && (
                  <div className="p21-subdrop" onClick={(event) => event.stopPropagation()}>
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

        <div className="rail-group-label">科研任务</div>
        {scope === "team" ? (
          <div className="rail-empty-hint">团队空间即将开放</div>
        ) : (
          <>
            <div className="rail-section">
              <div className="rail-section-hd">
                <span className="rail-section-title"><MessagesSquare />Agent</span>
                <span className="rail-section-actions">
                  {!showSearchBox && sessions.length > 0 && (
                    <button
                      type="button"
                      className="rail-section-add"
                      title="搜索对话任务"
                      aria-label="搜索对话任务"
                      onClick={() => {
                        setSearchOpen(true);
                        window.setTimeout(() => searchInputRef.current?.focus(), 0);
                      }}
                    >
                      <Search />
                    </button>
                  )}
                  <button type="button" className="rail-section-add" title="新建对话任务" aria-label="新建对话任务" disabled={!sessionsHydrated || creatingSession} onClick={onCreateSession}>
                    <Plus />
                  </button>
                </span>
              </div>
              {showSearchBox && (
                <div className="rail-search" data-testid="rail-session-search-wrap">
                  <Search className="rail-search-ico" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    className="rail-search-input"
                    data-testid="rail-session-search"
                    value={sessionQuery}
                    onChange={(event) => setSessionQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setSessionQuery("");
                        if (sessions.length < 8) setSearchOpen(false);
                      }
                    }}
                    placeholder={`搜索对话 (${sessions.length})`}
                    aria-label="搜索对话任务"
                  />
                  {sessionQuery && (
                    <button
                      type="button"
                      className="rail-search-clear"
                      data-testid="rail-session-search-clear"
                      aria-label="清空搜索"
                      onClick={() => {
                        setSessionQuery("");
                        searchInputRef.current?.focus();
                      }}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
              <div className="pspace-list rail-section-list">
                {normalizedQuery && filteredSessions.length === 0 ? (
                  <div className="rail-search-empty" data-testid="rail-search-empty">
                    <span>未找到匹配对话</span>
                    <button type="button" onClick={() => setSessionQuery("")}>清空</button>
                  </div>
                ) : filteredSessions.map((session) => {
                  const selected = !researchActive && session.id === activeSessionId;
                  return (
                    <div key={session.id} className={`p21-t${selected ? " cur" : ""}`} role="button" tabIndex={0}
                      onClick={() => onSelectSession(session.id)}
                      onKeyDown={(event) => { if (event.key === "Enter") onSelectSession(session.id); }}>
                      <MessageSquareText className={`rail-item-ico${selected ? " cur" : ""}`} />
                      <span className="p21-tn">{session.name}</span>
                      {hostStateOf && <HostDot state={hostStateOf(session.id)} className="rail-host-dot" />}
                      <button type="button" className="p21-more" data-act="menu" data-tip="更多"
                        onClick={(event) => { event.stopPropagation(); setMenu({ x: event.clientX, y: event.clientY, session, kind: "agent" }); }}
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
                <button type="button" className="rail-section-add" title="新建深度研究" aria-label="新建深度研究" onClick={onCreateResearch}>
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
                      onKeyDown={(event) => { if (event.key === "Enter") onSelectResearch(session.id); }}>
                      <FileText className={`rail-item-ico research${selected ? " cur" : ""}${done ? " done" : ""}`} />
                      <span className="p21-tn">{session.title}</span>
                      <button type="button" className="p21-more" data-act="menu" data-tip="更多"
                        onClick={(event) => { event.stopPropagation(); setMenu({ x: event.clientX, y: event.clientY, session, kind: "research" }); }}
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

      <div className="railft" ref={acctRef}>
        {user ? (
          <>
            {acctOpen && (
              <div className="racct-pop" role="menu" aria-label="账号菜单">
                <div className="racct-hd">
                  <span className="racct-av" aria-hidden="true">{initial}</span>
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
                {user.role === "admin" && (
                  <Link to="/admin/users" role="menuitem" className="racct-mi" onClick={() => setAcctOpen(false)}>
                    <Shield aria-hidden="true" /><span>用户管理</span>
                  </Link>
                )}
                <div className="racct-sep" />
                <button
                  type="button"
                  role="menuitem"
                  className="racct-mi racct-out"
                  onClick={() => {
                    setAcctOpen(false);
                    logout();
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
              <span className="railacct-av" aria-hidden="true">{initial}</span>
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

      {menu && (
        <div className="p21-menu on" style={{ left: Math.max(12, menu.x - 148), top: Math.min(menu.y + 8, (typeof window !== "undefined" ? window.innerHeight : 9999) - 96) }}
          onClick={(event) => event.stopPropagation()} role="menu">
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
