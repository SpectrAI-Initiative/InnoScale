import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { isCompletedEmailAction } from "@/lib/auth/email-action";

/** Safety net when theme CSS truncates (missing charset + CJK comments) or the
 *  parent theme leaks English locale / "Sign in with" copy into the iframe. */
function polishHostedLogin(document: Document | null) {
  if (!document?.head || document.getElementById("innoscale-dialog-polish")) return;

  const style = document.createElement("style");
  style.id = "innoscale-dialog-polish";
  style.textContent = `
    .kc-login-divider,
    .pf-v5-c-login__main-header-utilities,
    .pf-v5-c-form-control:has(#login-select-toggle),
    #login-select-toggle,
    .is-social,
    .is-divider,
    .is-hint,
    .is-terms,
    #kc-social-providers { display: none !important; }
  `;
  document.head.appendChild(style);

  for (const label of document.querySelectorAll('label[for="username"] .pf-v5-c-form__label-text, label[for="username"]')) {
    if (/手机号/.test(label.textContent || "")) label.textContent = "邮箱";
  }
}

/**
 * Same-origin account card. The page underneath stays put; `.gld-backdrop`
 * blurs it. Keycloak renders inside the iframe and switches to the embedded
 * theme when it sees `window.self !== window.top`.
 */
export function QuickAuthDialog({ href, onClose, resumeEmailAction = false }: { href: string | null; onClose: () => void; resumeEmailAction?: boolean }) {
  const resumed = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const [height, setHeight] = useState(520);

  useEffect(() => {
    resumed.current = false;
    const element = dialog.current;
    if (!href || !element) return;
    if (!element.open) element.showModal();
    return () => {
      observer.current?.disconnect();
      if (element.open) element.close();
    };
  }, [href]);

  if (!href) return null;
  return (
    <dialog ref={dialog} className="gld-native" aria-label="InnoScale 账号"
      onKeyDown={(event) => { if (event.key === "Escape") onClose(); }}
      onCancel={(event) => {
        // Chrome fires cancel when the caret moves into the framed login page.
        // Escape still closes, via onKeyDown above and the frame's own listener.
        event.preventDefault();
      }}>
      <div className="gld-backdrop gld-auth-overlay" onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}>
        <div className="gld-auth-window">
          <button type="button" className="gld-close" onClick={onClose} aria-label="关闭账号弹窗">
            <X aria-hidden="true" />
          </button>
          <iframe key={href} title="InnoScale 账号" referrerPolicy="no-referrer" src={href}
            style={{ height }} onLoad={(event) => {
              observer.current?.disconnect();
              const frame = event.currentTarget;
              const document = frame.contentDocument;
              const info = document?.querySelector("#kc-info-message .instruction");
              const actionPage = document?.location.pathname.startsWith("/auth/realms/innoscale/login-actions/");
              if (resumeEmailAction && !resumed.current && actionPage &&
                isCompletedEmailAction(info?.textContent ?? "")) {
                resumed.current = true;
                const completion = new URLSearchParams({ embedded: "1", next: "/enter" });
                const next = new URLSearchParams({ next: `/login?${completion}` });
                frame.contentWindow?.location.replace(`/api/auth/oidc/start?${next}`);
                return;
              }
              if (document && document.documentElement.dataset.innoscaleEscape !== "1") {
                document.documentElement.dataset.innoscaleEscape = "1";
                document.addEventListener("keydown", (keyEvent) => {
                  if (keyEvent.key === "Escape") onClose();
                });
              }
              polishHostedLogin(document);
              const card = document?.querySelector(".pf-v5-c-login__container");
              if (!card) return;
              const resize = () => setHeight(Math.ceil(card.getBoundingClientRect().height));
              observer.current = new ResizeObserver(resize);
              observer.current.observe(card);
              resize();
            }} />
        </div>
      </div>
    </dialog>
  );
}
