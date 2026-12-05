"use client";

import { useEffect, useRef, useState } from "react";
import { isCompletedEmailAction } from "@/lib/auth/oidc/action-completion";
import { X } from "lucide-react";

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
      element.close();
    };
  }, [href]);

  if (!href) return null;
  return (
    <dialog ref={dialog} className="gld-native" aria-label="InnoScale 账号"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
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
