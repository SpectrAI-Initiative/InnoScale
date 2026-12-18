import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router";
import { SIGNED_OUT_OIDC_STATE } from "@/lib/auth/constants";
import { identityStartHref, resolvePostLoginPath } from "@/lib/auth/login-flow";
import { useAuthUser } from "@/lib/hooks/use-auth";

const BRAND_LOGO =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHJlY3QgeD0iMCIgeT0iMCIgd2lkdGg9IjI0IiBoZWlnaHQ9IjI0IiByeD0iNi43MiIgZmlsbD0iIzE1MUMyRiIvPjxyZWN0IHg9IjcuMDUiIHk9IjYuNTUiIHdpZHRoPSIyLjYyIiBoZWlnaHQ9IjEwLjkiIHJ4PSIxLjMxIiBmaWxsPSIjRkZGRkZGIi8+PHBhdGggZD0iTTEwLjMgNi41NWgzLjVhMy4wNSAzLjA1IDAgMCAxIDAgNS45SDEwLjN6IiBmaWxsPSIjRkZGRkZGIi8+PHBhdGggZD0iTTEwLjMgMTIuOWgzLjJhMi45IDIuOSAwIDAgMSAwIDUuNkgxMC4zeiIgZmlsbD0iI0ZGRkZGRiIvPjxjaXJjbGUgY3g9IjEwLjYiIGN5PSIxMC4xNSIgcj0iMS42IiBmaWxsPSIjNEFDQ0Y1Ii8+PC9zdmc+";

/**
 * `/login`: hands the browser to Keycloak through the control plane. The
 * identity provider owns the sign-in page; this page only shows the in-between
 * and recovery states. It is a public path (src/lib/auth/constants.ts).
 *
 * After SSO logout Keycloak returns here with `state=innoscale-signed-out`.
 * Stay signed out — do not immediately open another authorize request (that
 * would silently recreate the app session while the IdP session still exists).
 */
export function LoginPage() {
  const [searchParams] = useSearchParams();
  const { user, isLoading, isAuthDisabled } = useAuthUser();
  const redirectingRef = useRef(false);
  const oidcError = searchParams.get("oidc_error");
  const oidcUnavailable = searchParams.get("oidc_unavailable");
  const embedded = searchParams.get("embedded") === "1";
  const signedOut = searchParams.get("state") === SIGNED_OUT_OIDC_STATE;

  useEffect(() => {
    if (redirectingRef.current) return;
    const replaceLocation = (destination: string) => {
      if (embedded && window.top && window.top !== window) {
        window.top.location.replace(destination);
      } else {
        window.location.replace(destination);
      }
    };
    if (isAuthDisabled) {
      replaceLocation("/");
      return;
    }
    if (isLoading) return;
    if (user) {
      redirectingRef.current = true;
      replaceLocation(resolvePostLoginPath(searchParams.get("next"), user.role));
      return;
    }
    if (signedOut) {
      redirectingRef.current = true;
      replaceLocation("/");
      return;
    }
    if (!oidcError && !oidcUnavailable) {
      redirectingRef.current = true;
      window.location.replace(identityStartHref(searchParams));
    }
  }, [embedded, isAuthDisabled, isLoading, oidcError, oidcUnavailable, searchParams, signedOut, user]);

  if (isAuthDisabled || (user && !isLoading) || signedOut) {
    if (embedded) return null;
    return <main className="ib-auth"><p className="ib-auth-redirect">正在跳转…</p></main>;
  }

  if (oidcUnavailable || oidcError) {
    return (
      <main className="ib-auth">
        <div className="au-card au-login-error">
          <div className="au-brand"><span className="au-logo" style={{ backgroundImage: `url("${BRAND_LOGO}")` }} /><span className="au-word">InnoScale</span></div>
          <h1 className="au-title">{oidcError === "identity_conflict" ? "请切换登录账号" : "身份服务不可用"}</h1>
          <p className="au-sub">
            {oidcError === "identity_conflict"
              ? "此邮箱已关联其他登录身份。请使用原登录环境，或换一个邮箱继续。"
              : oidcUnavailable
              ? "暂时无法连接登录服务，请稍后重试。"
              : "登录未完成，请重试。"}
          </p>
          <a className="au-btn" href="/api/auth/oidc/start?prompt=login&next=%2Fenter">重新登录</a>
        </div>
      </main>
    );
  }

  return <main className="ib-auth"><p className="ib-auth-redirect">正在前往身份服务…</p></main>;
}
