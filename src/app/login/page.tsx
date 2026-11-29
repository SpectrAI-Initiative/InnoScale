"use client";

import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  completeCliBrowserHandoff,
  parseCliHandoffParams,
} from "@/lib/auth/cli-handoff";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { useAuthUser } from "@/lib/hooks/use-auth";

const BRAND_LOGO =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3QgeD0iMCIgeT0iMCIgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNi43MiIgcnk9IjYuNzIiIGZpbGw9IiMxNTFDMkYiLz48cmVjdCB4PSI3LjA1IiB5PSI2LjU1IiB3aWR0aD0iMi42MiIgaGVpZ2h0PSIxMC45IiByeD0iMS4zMSIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0xMC4zIDYuNTVoMy41YTMuMDUgMy4wNSAwIDAgMSAwIDUuOUgxMC4zeiIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0xMC4zIDEyLjloMy4yYTIuOSAyLjkgMCAwIDEgMCA1LjZIMTAuM3oiIGZpbGw9IiNGRkZGRkYiLz48Y2lyY2xlIGN4PSIxMC42IiBjeT0iMTAuMTUiIHI9IjEuNiIgZmlsbD0iIzRBNUNGNSIvPjwvc3ZnPg==";

function resolvePostLoginPath(next: string | null, role: "admin" | "user"): string {
  return resolveRoleAwareRedirectPath(next, role, "/");
}

function identityStartHref(searchParams: URLSearchParams) {
  const params = new URLSearchParams();
  const next = searchParams.get("next");
  if (next) params.set("next", next);
  if (searchParams.has("cliCallback")) {
    params.set("next", `/login?${searchParams.toString()}`);
  }
  const query = params.toString();
  return `/api/auth/oidc/start${query ? `?${query}` : ""}`;
}

export default function LoginPage() {
  const searchParams = useSearchParams();
  const { user, isLoading, isAuthDisabled } = useAuthUser();
  const [error, setError] = useState("");
  const [cliHandoffLoading, setCliHandoffLoading] = useState(false);
  const redirectingRef = useRef(false);
  const cliHandoff = parseCliHandoffParams(searchParams);
  const oidcError = searchParams.get("oidc_error");
  const oidcUnavailable = searchParams.get("oidc_unavailable");

  useEffect(() => {
    if (redirectingRef.current) return;
    if (isAuthDisabled) {
      window.location.replace("/");
      return;
    }
    if (isLoading) return;
    if (user && !cliHandoff) {
      window.location.replace(resolvePostLoginPath(searchParams.get("next"), user.role));
      return;
    }
    if (user && cliHandoff) return;
    if (!oidcError && !oidcUnavailable) {
      redirectingRef.current = true;
      window.location.replace(identityStartHref(searchParams));
    }
  }, [cliHandoff, isAuthDisabled, isLoading, oidcError, oidcUnavailable, searchParams, user]);

  async function handleCliHandoffClick() {
    setCliHandoffLoading(true);
    setError("");
    try {
      await completeCliBrowserHandoff(searchParams);
      redirectingRef.current = true;
      window.location.replace(resolvePostLoginPath(searchParams.get("next"), user?.role === "admin" ? "admin" : "user"));
    } catch (handoffError) {
      setError(handoffError instanceof Error ? handoffError.message : "CLI 登录失败");
    } finally {
      setCliHandoffLoading(false);
    }
  }

  if (isAuthDisabled) {
    return <main className="ib-auth"><p className="ib-auth-redirect">认证已关闭，正在跳转…</p></main>;
  }
  if (user && !cliHandoff) {
    return <main className="ib-auth"><p className="ib-auth-redirect">正在跳转…</p></main>;
  }

  if (user && cliHandoff) {
    return (
      <main className="ib-auth">
        <div className="au-card au-card-cli">
          <div className="au-brand"><span className="au-logo" style={{ backgroundImage: `url("${BRAND_LOGO}")` }} /><span className="au-word">Innoscale</span></div>
          <h1 className="au-title">完成 CLI 登录</h1>
          <p className="au-sub">授权 CLI 使用你当前的浏览器会话。</p>
          {error && <p className="au-err" role="alert">{error}</p>}
          <button className="au-btn" type="button" disabled={cliHandoffLoading} onClick={handleCliHandoffClick}>
            {cliHandoffLoading ? "正在完成…" : "完成 CLI 登录"}
          </button>
        </div>
      </main>
    );
  }

  if (oidcUnavailable || oidcError) {
    return (
      <main className="ib-auth">
        <div className="au-card">
          <div className="au-brand"><span className="au-logo" style={{ backgroundImage: `url("${BRAND_LOGO}")` }} /><span className="au-word">Innoscale</span></div>
          <h1 className="au-title">身份服务不可用</h1>
          <p className="au-sub">
            {oidcUnavailable
              ? "Keycloak / OIDC 尚未正确配置，无法完成登录或注册。"
              : "身份登录失败。请重试，或联系管理员检查 Keycloak 配置。"}
          </p>
          <a className="au-btn" href={identityStartHref(searchParams)}>重试登录</a>
        </div>
      </main>
    );
  }

  return <main className="ib-auth"><p className="ib-auth-redirect">正在前往身份服务…</p></main>;
}
