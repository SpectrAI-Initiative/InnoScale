"use client";

import { useState, type FormEvent } from "react";
import { AuthShell } from "./auth-shell";

export function CompleteRegistration({ destination }: { destination: string }) {
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name) {
      setError("请输入昵称");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/user/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error || "暂时无法保存昵称");
      }
      window.location.replace(destination);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "暂时无法保存昵称");
      setSaving(false);
    }
  }

  return (
    <AuthShell overlay labelledBy="complete-registration-title">
      <h1 className="lgs-title" id="complete-registration-title">设置昵称</h1>
      <form className="lgs-formbody" onSubmit={submit}>
        <label className="lgs-label" htmlFor="register-name">昵称</label>
        <input id="register-name" name="name" autoComplete="nickname"
          maxLength={40} disabled={saving} required />
        {error && <p className="lgs-err" role="alert">{error}</p>}
        <button className="gld-primary" type="submit" disabled={saving}>
          {saving ? "正在保存…" : "继续"}
        </button>
      </form>
    </AuthShell>
  );
}
