"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { completeCliBrowserHandoff, parseCliHandoffParams } from "@/lib/auth/cli-handoff";
import { accountEntryHref, buildIdentityStartHref } from "@/lib/auth/oidc/start-url";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { AuthShell } from "./auth-shell";

export function AccountEntry({ action }: { action: "login" | "register" }) {
  const params = useSearchParams();
  const { user, isLoading, isAuthDisabled } = useAuthUser();
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const cliHandoff = Boolean(parseCliHandoffParams(params));
  const next = params.get("next");
  const register = action === "register";
  const oidcUnavailable = params.has("oidc_unavailable");
  const oidcError = params.has("oidc_error");

  const signedOut = action === "login" && params.get("state") === "innoscale-signed-out";
  const embedded = params.get("embedded") === "1";
  const start = buildIdentityStartHref(action, params, params.get("email") ?? undefined);

  useEffect(() => {
    if (signedOut) {
      window.location.replace("/");
      return;
    }
    if (isLoading) return;
    if (isAuthDisabled) {
      window.location.replace("/");
    } else if (user && !cliHandoff) {
      const destination = resolveRoleAwareRedirectPath(next, user.role, "/enter");
      if (embedded && window.top && window.top !== window) window.top.location.replace(destination);
      else window.location.replace(destination);
    } else if (!user && !oidcUnavailable && !oidcError && !embedded) {
      const modal = new URLSearchParams({ account: action });
      if (next) modal.set("next", next);
      const email = params.get("email");
      if (email) modal.set("email", email);
      window.location.replace(cliHandoff ? start : `/?${modal}`);
    }
  }, [action, params, cliHandoff, embedded, isAuthDisabled, isLoading, next, oidcError, oidcUnavailable, start, user, signedOut]);

  if (signedOut || isLoading || isAuthDisabled || (user && !cliHandoff)) {
    if (embedded) return null;
    return <AuthShell><p role="status" className="lgs-redirect">正在准备账号服务…</p></AuthShell>;
  }

  async function finishCliHandoff() {
    if (!user) return;
    setSubmitting(true);
    setError("");
    try {
      await completeCliBrowserHandoff(params);
      window.location.replace(resolveRoleAwareRedirectPath(next, user.role, "/enter"));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "CLI 登录失败");
      setSubmitting(false);
    }
  }

  if (user && cliHandoff) {
    return (
      <AuthShell>
        <h1 className="lgs-title">完成 CLI 登录</h1>
        <p className="lgs-sub">授权 CLI 使用当前浏览器会话。</p>
        {error && <p className="lgs-err" role="alert">{error}</p>}
        <button type="button" className="lgs-btn" disabled={submitting} onClick={finishCliHandoff}>
          {submitting ? "正在完成…" : "完成 CLI 登录"}
        </button>
      </AuthShell>
    );
  }

  return (
    <AuthShell>
      <h1 className="lgs-title">{register ? "创建 InnoScale 账号" : "登录 InnoScale"}</h1>
      {(oidcError || oidcUnavailable) ? (
        <p className="lgs-err" role="alert">
          {oidcUnavailable ? "身份服务暂时不可用。请稍后重试或联系管理员。" : "身份验证未完成，请重试。"}
        </p>
      ) : <p className="lgs-sub" role="status">正在打开{register ? "注册" : "登录"}表单…</p>}
      <a className="lgs-btn" href={start}>{oidcError || oidcUnavailable ? "重试" : "打开表单"}</a>
      <p className="lgs-alt">
        {register ? "已有账号？" : "还没有账号？"}
        <Link href={accountEntryHref(register ? "login" : "register", params, params.get("email") ?? undefined)}>
          {register ? "去登录" : "创建账号"}
        </Link>
      </p>
    </AuthShell>
  );
}
