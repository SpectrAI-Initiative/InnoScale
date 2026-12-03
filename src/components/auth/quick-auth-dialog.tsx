"use client";

import { useLayoutEffect, useRef } from "react";
import { X } from "lucide-react";
import { accountEntryHref, buildIdentityStartHref } from "@/lib/auth/oidc/start-url";
import { AuthIntro } from "./auth-shell";

export function QuickAuthDialog({ open, onClose, next }: { open: boolean; onClose: () => void; next: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const entry = new URLSearchParams({ next });
  const finish = new URLSearchParams({ embedded: "1", next });
  const source = new URLSearchParams({ next: `/login?${finish}` });

  useLayoutEffect(() => {
    const element = dialog.current;
    if (open && element && !element.open) element.showModal();
    if (!open && element?.open) element.close();
  }, [open]);

  return (
    <dialog ref={dialog} className="gld-native" aria-labelledby="gld-login-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      {open && <div className="gld-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}>
        <div className="gld-card">
          <button type="button" className="gld-close" onClick={onClose} aria-label="关闭登录弹窗">
            <X aria-hidden="true" />
          </button>
          <section className="gld-intro"><AuthIntro /></section>
          <section className="gld-panel">
            <div className="gld-form">
              <h3 id="gld-login-title">登录 InnoScale</h3>
              <p className="gld-sub">使用机构邮箱和密码，直接进入你的工作空间</p>
              <iframe className="gld-identity-frame" title="InnoScale 登录表单"
                referrerPolicy="no-referrer" src={buildIdentityStartHref("login", source)} />
              <p className="gld-alt">
                还没有账号？
                <button type="button" onClick={() => window.location.assign(accountEntryHref("register", entry))}>创建账号</button>
              </p>
            </div>
          </section>
        </div>
      </div>}
    </dialog>
  );
}
