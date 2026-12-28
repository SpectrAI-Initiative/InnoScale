import { useState } from "react";
import { useTheme } from "next-themes";
import { useLocaleSwitch } from "@/i18n/locale-context";
import { useTranslations } from "@/i18n";
import { toast } from "sonner";
import { ChevronRight, LogOut, RefreshCw } from "lucide-react";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { useFontSize } from "@/lib/hooks/use-font-size";
import { FONT_OPTIONS, useFontFamily } from "@/lib/hooks/use-font-family";
import { logoutThroughIdentityProvider } from "@/lib/auth/logout-client";
import { AccountSettings } from "./account-settings";
import { ConversationStyleSettings } from "./settings-extras";
import { SubscriptionSettings, UsageSettings } from "./billing-settings";
import { SETTINGS_SECTIONS, SUPPORT_EMAIL, type SettingsSection } from "./settings-nav";

/** account rows read a timestamp; a missing one stays a quiet dash */
function formatTime(iso?: string | null) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function SettingsView({
  onBack,
  section: sectionProp,
  onSectionChange,
}: {
  onBack: () => void;
  section?: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
}) {
  const t = useTranslations("shell");
  const { user } = useAuthUser();
  const [localSection, setLocalSection] = useState<SettingsSection>(sectionProp ?? "account");
  const section = sectionProp ?? localSection;
  const setSection = (next: SettingsSection) => {
    setLocalSection(next);
    onSectionChange?.(next);
  };
  const [pending, setPending] = useState(false);

  const logout = async () => {
    setPending(true);
    try {
      await logoutThroughIdentityProvider();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("logoutFailed"));
      setPending(false);
    }
  };

  return (
    <div className="st-view">
      <nav className="st-nav">
        <div className="st-navhd">
          <button className="st-backbtn" type="button" onClick={onBack} aria-label="返回上一页" title="返回上一页">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M10 3L5 8l5 5" /></svg>
          </button>
          <span className="st-navttl">设置</span>
        </div>
        {SETTINGS_SECTIONS.map((item) => {
          const Icon = item.icon;
          return (
            <button key={item.id} type="button" className={`st-navitem${section === item.id ? " on" : ""}`} onClick={() => setSection(item.id)}>
              <Icon />{item.label}
            </button>
          );
        })}
      </nav>

      <div className="st-mainin">
        <div className="st-sheet">
          {/* 账号与安全 —— demo 的单张白卡只读行 */}
          {section === "account" && <AccountSettings />}

          {/* 通用 —— demo 的三张卡片，从上到下 */}
          {section === "general" && <GeneralSettings />}

          {section === "style" && <ConversationStyleSettings />}
          {section === "subscription" && <SubscriptionSettings userId={user?.id} />}
          {section === "usage" && <UsageSettings key={user?.id} userId={user?.id} />}

          {section === "support" && SUPPORT_EMAIL && (
            <section>
              <div className="st-phead"><h1 className="st-ptitle">联系支持</h1></div>
              <a className="st-srclink" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>
            </section>
          )}

        </div>
      </div>
    </div>
  );
}

function GeneralSettings() {
  const t = useTranslations("shell");
  const { theme, setTheme } = useTheme();
  const { locale, setLocale } = useLocaleSwitch();
  const { fontSize, increase, decrease, reset } = useFontSize();
  const { fontFamily, setFontFamily, reset: resetFont } = useFontFamily();


  return (
    <section id="st-panel-general" className="st-on">
      <div className="st-phead"><h1 className="st-ptitle">通用</h1><p className="st-psub">调整外观与显示偏好</p></div>
      <div className="st-gen-grid">
        <div className="st-gen-card">
          <h3>主题风格</h3>
          <p className="st-gen-desc">选择界面的明暗风格</p>
          <div className="st-gen-ctl">
            <span>外观</span>
            <div className="st-theme-seg" role="group" aria-label="主题外观">
              {(["system", "light", "dark"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  className={`st-theme-seg-btn${(theme ?? "system") === value ? " on" : ""}`}
                  aria-pressed={(theme ?? "system") === value}
                  onClick={() => setTheme(value)}
                >
                  {value === "system" ? "跟随系统" : value === "light" ? "亮色" : "暗色"}
                </button>
              ))}
            </div>
          </div>
          <div className="st-gen-ctl" style={{ marginTop: 12 }}>
            <span>语言</span>
            <div className="st-theme-seg" role="group" aria-label="界面语言">
              <button
                type="button"
                className={`st-theme-seg-btn${locale === "zh" ? " on" : ""}`}
                aria-pressed={locale === "zh"}
                onClick={() => setLocale("zh")}
              >简体中文</button>
              <button
                type="button"
                className={`st-theme-seg-btn${locale === "en" ? " on" : ""}`}
                aria-pressed={locale === "en"}
                onClick={() => setLocale("en")}
              >English</button>
            </div>
          </div>
        </div>

        <div className="st-gen-card">
          <h3>字号</h3>
          <p className="st-gen-desc">调整界面文字大小，范围 12–24px</p>
          <div className="st-gen-ctl st-gen-stepper">
            <button className="st-gen-step" type="button" onClick={decrease} aria-label="减小字号">−</button>
            <b>{fontSize}px</b>
            <button className="st-gen-step" type="button" onClick={increase} aria-label="增大字号">+</button>
            <button className="st-gen-reset" type="button" onClick={reset}><RefreshCw />重置</button>
          </div>
        </div>

        <div className="st-gen-card">
          <h3>字体</h3>
          <p className="st-gen-desc">选择界面字体</p>
          <div className="st-gen-ctl">
            <select className="st-gen-sel" value={fontFamily} onChange={(e) => setFontFamily(e.target.value as typeof fontFamily)}>
              {FONT_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
            </select>
            <button className="st-gen-reset" type="button" onClick={resetFont}><RefreshCw />重置</button>
          </div>
          <p className="st-gen-sample">科研人员的个人 Agent · The quick brown fox jumps over the lazy dog 0123456789</p>
        </div>
      </div>
    </section>
  );
}
