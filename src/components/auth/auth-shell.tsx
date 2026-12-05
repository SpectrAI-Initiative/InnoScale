import type { ReactNode } from "react";

/** 统一品牌标识：青绿渐变六边形 N，透明底 PNG（见 public/innoscale-logo.png）。 */
export const BRAND_LOGO = "/innoscale-logo.png";

/**
 * Shared left-hand story panel. Used by the full-page login/register screens
 * and by the in-page sign-in dialog so all entry points stay visually identical.
 */
export function AuthIntro() {
  return (
    <>
      <div className="gld-brand">
        <span className="gld-mark" style={{ backgroundImage: `url("${BRAND_LOGO}")` }} aria-hidden="true" />
        <b>InnoScale</b>
      </div>
      <h2 id="gld-title">
        不止给答案，
        <br />
        更给出清晰的科学推理。
      </h2>
      <p>每个问题都有可追溯的推理链：证据从哪来、结论如何成立、下一步怎么验证。</p>
      <ul>
        <li>连续检索、阅读与验证，把问题推进到结论。</li>
        <li>长程记忆保留研究方向，跨会话不必重复交代。</li>
        <li>具有强大主动思考能力，在遇到瓶颈时推你一把。</li>
      </ul>
    </>
  );
}

export function AuthShell({ children, labelledBy, overlay }: { children: ReactNode; labelledBy?: string; overlay?: boolean }) {
  return (
    <main className={overlay ? "gld-backdrop gld-profile-overlay" : "gld-backdrop gld-profile-completion"} aria-labelledby={labelledBy} role={overlay ? "dialog" : undefined} aria-modal={overlay || undefined}>
      <div className="gld-card">
        <section className="gld-intro"><AuthIntro /></section>
        <section className="gld-panel">
          <div className="gld-form">{children}</div>
        </section>
      </div>
    </main>
  );
}
