"use client";

import { useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Camera, LogOut, X } from "lucide-react";
import { UserAvatar } from "@/components/auth/user-avatar";
import { logoutThroughIdentityProvider } from "@/lib/auth/logout-client";
import { useAuthUser } from "@/lib/hooks/use-auth";
import type { PublicUser } from "@/types/auth";

const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];

async function compressAvatar(file: File): Promise<string> {
  if (!AVATAR_TYPES.includes(file.type)) throw new Error("请选择 PNG、JPG、WebP 或 GIF 图片");
  if (file.size > 8 * 1024 * 1024) throw new Error("原图不能超过 8 MB");

  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const size = Math.min(image.naturalWidth, image.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = Math.min(256, size);
    const ctx = canvas.getContext("2d");
    if (!ctx || !size) throw new Error("无法读取这张图片");
    ctx.drawImage(image, (image.naturalWidth - size) / 2, (image.naturalHeight - size) / 2,
      size, size, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

function formatTime(value?: string | null) {
  if (!value) return "—";
  const date = new Date(value.includes("T") ? value : value.replace(" ", "T") + "Z");
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

export function AccountSettings() {
  const { user, mutate, isAuthDisabled } = useAuthUser();
  const file = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ error?: boolean; text: string } | null>(null);
  const editable = Boolean(user) && !isAuthDisabled;
  const disabled = !editable || busy;

  async function saveProfile(payload: { name?: string; avatar?: string | null }, success: string) {
    const response = await fetch("/api/user/profile", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await response.json().catch(() => null) as { user?: PublicUser; error?: string } | null;
    if (!response.ok || !data?.user) throw new Error(data?.error || "保存失败，请重试");
    const updated = data.user;
    await mutate((current) => current?.user.id === updated.id ? { ...current, user: updated } : current, { revalidate: false });
    setNotice({ text: success });
  }

  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setNotice(null);
    try {
      await action();
    } catch (error) {
      setNotice({ error: true, text: error instanceof Error ? error.message : "操作失败，请重试" });
    } finally {
      setBusy(false);
    }
  }

  function pickAvatar(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0];
    event.target.value = "";
    if (!selected || disabled) return;
    void perform(async () => saveProfile({ avatar: await compressAvatar(selected) }, "头像已更新"));
  }

  function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || draft === null) return;
    const name = draft.trim();
    if (!name) {
      setNotice({ error: true, text: "昵称不能为空" });
      return;
    }
    if (name === user?.name) {
      setDraft(null);
      return;
    }
    void perform(async () => {
      await saveProfile({ name }, "昵称已更新");
      setDraft(null);
    });
  }

  return (
    <section id="st-panel-account" className="st-on">
      <header className="st-phead">
        <h1 className="st-ptitle">账号与安全</h1>
        <p className="st-psub">个人资料与登录邮箱</p>
      </header>

      <div className="st-acct-combo st-profile-card">
        <div className="ac-row st-profile-hero">
          <span className="ac-k">头像</span>
          <div className="st-profile-avatar-wrap">
            <button type="button" className="st-profile-avatar" disabled={disabled}
              aria-label="更换头像" onClick={() => file.current?.click()}>
              <UserAvatar avatar={user?.avatar ?? null} />
              {editable && <span className="st-profile-add" aria-hidden="true"><Camera size={14} /></span>}
            </button>
            {editable && user?.avatar && (
              <button type="button" className="st-profile-clear" disabled={disabled} aria-label="恢复默认头像"
                onClick={() => void perform(() => saveProfile({ avatar: null }, "已恢复默认头像"))}><X size={14} /></button>
            )}
            <input ref={file} hidden type="file" accept={AVATAR_TYPES.join(",")} onChange={pickAvatar} />
          </div>
        </div>

        <div className="ac-row">
          <span className="ac-k">昵称</span>
          {draft !== null ? (
            <form className="ac-edit-inline" onSubmit={saveName}>
              <input className="ac-edit-input" aria-label="昵称" value={draft} maxLength={40} autoFocus
                disabled={disabled} onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Escape" && !busy) setDraft(null); }} />
              <button className="ac-edit-save" type="submit" disabled={disabled}>保存</button>
              <button className="ac-edit-cancel" type="button" disabled={disabled} onClick={() => setDraft(null)}>取消</button>
            </form>
          ) : (
            <span className="ac-v ac-profile-value">
              <span>{user?.name || "—"}</span>
              {editable && <button type="button" className="ac-edit-trigger" disabled={disabled}
                onClick={() => { setNotice(null); setDraft(user?.name ?? ""); }}>修改</button>}
            </span>
          )}
        </div>

        <div className="ac-row"><span className="ac-k">邮箱</span><span className="ac-v ac-mono">{user?.email || "—"}</span></div>
        <div className="ac-row"><span className="ac-k">用户 ID</span><span className="ac-v ac-mono">{user?.id || "—"}</span></div>
        <div className="ac-row"><span className="ac-k">最近登录</span><span className="ac-v ac-dim">{formatTime(user?.lastLoginAt)}</span></div>
        <div className="ac-row"><span className="ac-k">注册时间</span><span className="ac-v ac-dim">{formatTime(user?.createdAt)}</span></div>
        {editable && (
          <button type="button" className="ac-row ac-action ac-logout w-full" disabled={disabled}
            onClick={() => void perform(logoutThroughIdentityProvider)}><LogOut />退出登录</button>
        )}
      </div>

      {notice && <p className={`st-profile-notice ${notice.error ? "err" : "ok"}`} role={notice.error ? "alert" : "status"}>{notice.text}</p>}
    </section>
  );
}
