"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  completeCliBrowserHandoff,
  parseCliHandoffParams,
} from "@/lib/auth/cli-handoff";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { useAuthUser } from "@/lib/hooks/use-auth";

const BRAND_LOGO =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3QgeD0iMCIgeT0iMCIgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNi43MiIgcnk9IjYuNzIiIGZpbGw9IiMxNTFDMkYiLz48cmVjdCB4PSI3LjA1IiB5PSI2LjU1IiB3aWR0aD0iMi42MiIgaGVpZ2h0PSIxMC45IiByeD0iMS4zMSIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0xMC4zIDYuNTVoMy41YTMuMDUgMy4wNSAwIDAgMSAwIDUuOUgxMC4zeiIgZmlsbD0iI0ZGRkZGRiIvPjxwYXRoIGQ9Ik0xMC4zIDEyLjloMy4yYTIuOSAyLjkgMCAwIDEgMCA1LjZIMTAuM3oiIGZpbGw9IiNGRkZGRkYiLz48Y2lyY2xlIGN4PSIxMC42IiBjeT0iMTAuMTUiIHI9IjEuNiIgZmlsbD0iIzRBNUNGNSIvPjwvc3ZnPg==";

function resolvePostRegisterPath(next: string | null, role: "admin" | "user"): string {
  return resolveRoleAwareRedirectPath(next, role, "/");
}

function identityRegisterHref(searchParams: URLSearchParams) {
  const params = new URLSearchParams({ action: "register" });
  const next = searchParams.get("next");
  if (next) params.set("next", next);
  if (searchParams.has("cliCallback")) {
    params.set("next", `/login?${searchParams.toString()}`);
  }
  return `/api/auth/oidc/start?${params.toString()}`;
}

export default function RegisterPage() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, isAuthDisabled } = useAuthUser();
  const [error, setError] = useState("");
  const [cliHandoffLoading, setCliHandoffLoading] = useState(false);
  const redirectingRef = useRef(false);
  const cliHandoff = parseCliHandoffParams(searchParams);

  useEffect(() => {
    if (redirectingRef.current) return;
    if (isAuthDisabled) {
      window.location.replace("/");
      return;
    }
    if (user && cliHandoff) return;
    redirectingRef.current = true;
    window.location.replace(identityRegisterHref(searchParams));
  }, [cliHandoff, isAuthDisabled, searchParams, user]);

  async function handleCliHandoffClick() {
    setCliHandoffLoading(true);
    setError("");
    try {
      await completeCliBrowserHandoff(searchParams);
      const role = user?.role === "admin" ? "admin" : "user";
      router.replace(resolvePostRegisterPath(searchParams.get("next"), role));
      router.refresh();
    } catch (handoffError) {
      setError(handoffError instanceof Error ? handoffError.message : "CLI 登录失败");
    } finally {
      setCliHandoffLoading(false);
    }
  }

  if (isAuthDisabled) {
    return <main className="ib-auth"><p className="ib-auth-redirect">认证已关闭，正在跳转…</p></main>;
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

  return <main className="ib-auth"><p className="ib-auth-redirect">正在前往身份服务注册…</p></main>;
}
