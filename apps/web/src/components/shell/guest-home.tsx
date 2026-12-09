import { useCallback, useEffect, useState, type CSSProperties, type MouseEvent } from "react";
import { QuickAuthDialog } from "@/components/auth/quick-auth-dialog";
import {
  ArrowUp,
  ChevronDown,
  FileSearch,
  FileText,
  FlaskConical,
  LineChart,
  LockKeyhole,
  MessagesSquare,
  Mic,
  Plus,
  SlidersHorizontal,
  Sparkles,
  UserRound,
  Zap,
} from "lucide-react";

const CHIPS = [
  { icon: FileSearch, label: "读一篇论文" },
  { icon: FlaskConical, label: "分析实验数据" },
  { icon: LineChart, label: "检索研究进展" },
];

/**
 * Signed-out surface: the same conversation shell a signed-in user sees, with
 * empty data. Authentication stays on this page: the account card opens over
 * a blurred backdrop and closes back to the same shell.
 */
/** 新手引导第 1 步「下一步」触发的登录事件 */
export const OPEN_LOGIN_EVENT = "innoscale:open-login";

/** Identity start loaded inside the account dialog. `embedded` tells the
 *  return hop to keep the card, instead of replacing the whole page. */
function guestAccountHref(): string {
  const finish = new URLSearchParams({ embedded: "1", next: "/enter" });
  const start = new URLSearchParams({ next: `/login?${finish}` });
  return `/api/auth/oidc/start?${start}`;
}

export function GuestHome({ authHref, onDismissAuth }: { authHref?: string; onDismissAuth?: () => void } = {}) {
  const [manualHref, setManualHref] = useState<string | null>(null);
  const [dismissedAuthHref, setDismissedAuthHref] = useState<string | null>(null);
  const href = manualHref ?? (authHref && authHref !== dismissedAuthHref ? authHref : null);

  const goLogin = useCallback(() => {
    setManualHref(guestAccountHref());
  }, []);
  const closeAuth = useCallback(() => {
    setManualHref(null);
    if (authHref) {
      setDismissedAuthHref(authHref);
      onDismissAuth?.();
    }
  }, [authHref, onDismissAuth]);

  useEffect(() => {
    window.addEventListener(OPEN_LOGIN_EVENT, goLogin);
    return () => window.removeEventListener(OPEN_LOGIN_EVENT, goLogin);
  }, [goLogin]);

  const loginOnActivate = (event: MouseEvent | { key: string }) => {
    if ("key" in event && event.key !== "Enter" && event.key !== " ") return;
    goLogin();
  };

  return (
    <main className="app guest-app">
      <aside className="rail">
        <button type="button" onClick={goLogin} className="brand" aria-label="登录 InnoScale">
          <span className="mk" aria-hidden="true" />
          <span className="nm">InnoScale</span>
        </button>

        <div className="pspace">
          <div className="rail-mode-tabs">
            <button type="button" className="rail-mode-tab on" onClick={goLogin}>
              <MessagesSquare />对话
            </button>
            <button type="button" className="rail-mode-tab" onClick={goLogin}>
              <FlaskConical />深度研究
            </button>
          </div>

          <button type="button" className="guest-rail-empty" onClick={goLogin}>
            <LockKeyhole className="guest-rail-empty-ico" />
            <span className="guest-rail-empty-title">登录后开启科研</span>
            <span className="guest-rail-empty-sub">会话与研究成果会保存在这里</span>
          </button>
        </div>

        <div className="railft">
          <button type="button" className="railacct guest-login-chip" onClick={goLogin}>
            <span className="railacct-av" aria-hidden="true"><UserRound /></span>
            <span className="railacct-nm">登录</span>
          </button>
        </div>
      </aside>

      <section className="mid">
        <header className="midhd">
          <div className="hdwrap">
            <span className="mtitle">新对话</span>
            <button type="button" className="text-xs text-muted-foreground hover:underline"
              onClick={() => window.dispatchEvent(new Event("innoscale:show-login-guide"))}>新手引导</button>
            <button type="button" className="guest-login-mobile" onClick={goLogin}>登录</button>
            <div className="tabs">
              <button type="button" className="pill" onClick={goLogin}>
                <Zap /><span>技能库</span>
              </button>
              <button type="button" className="pill" onClick={goLogin}>
                <FileText /><span>文献库</span>
              </button>
            </div>
          </div>
        </header>

        <div className="viewbody guest-view">
          <div className="guest-stage">
            <div className="ib-agent-empty mx-auto">
              <div className="ibe-headline">
                <span className="ibe-mark" aria-hidden="true"><Sparkles /></span>
                <span className="ibe-title">今天想研究什么？</span>
              </div>
              <div className="ibe-sub">从第一个问题开始，推进你的科研工作。</div>
            </div>

            <div className="ib-agent-composer guest-composer" onClick={goLogin} role="button" tabIndex={0}
              style={{ "--ib-input-height": "64px" } as CSSProperties}
              onKeyDown={loginOnActivate}>
              <div className="ib-agent-composer-inner">
                <div className="guest-composer-row">
                  <span className="guest-ph">输入问题或任务，/ 选择技能</span>
                </div>
                <div className="ib-agent-tools guest-tools">
                  <button type="button" className="guest-tool" data-tip="上传文件" onClick={goLogin}><Plus /></button>
                  <button type="button" className="guest-tool" data-tip="模型" onClick={goLogin}>
                    <SlidersHorizontal /><span>SciReasoner</span><ChevronDown className="guest-tool-chev" />
                  </button>
                  <button type="button" className="guest-tool" data-tip="智能体" onClick={goLogin}>
                    <span>智能体</span><ChevronDown className="guest-tool-chev" />
                  </button>
                  <span className="guest-tool-sep">
                    <button type="button" className="guest-tool" data-tip="语音" onClick={goLogin}><Mic /></button>
                    <span className="ib-agent-send guest-send guest-tool-send" aria-hidden="true"><ArrowUp /></span>
                  </span>
                </div>
              </div>
            </div>

            <div className="ib-empty-chips">
              {CHIPS.map(({ icon: Icon, label }) => (
                <button key={label} type="button" className="ib-empty-chip" onClick={goLogin}>
                  <Icon />
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <QuickAuthDialog href={href} onClose={closeAuth} resumeEmailAction={href?.startsWith("/auth/realms/innoscale/login-actions/action-token?")} />
    </main>
  );
}
