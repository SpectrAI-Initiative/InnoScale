import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { identityStartHref } from "@/lib/auth/login-flow";
import { useAuthUser } from "@/lib/hooks/use-auth";

/**
 * `/register`: the same Keycloak entry with `action=register`. Public path
 * (src/lib/auth/constants.ts); the identity provider owns the sign-up form.
 */
export function RegisterPage() {
  const [searchParams] = useSearchParams();
  const { isAuthDisabled } = useAuthUser();

  useEffect(() => {
    if (isAuthDisabled) {
      window.location.replace("/");
      return;
    }
    window.location.replace(identityStartHref(searchParams, "register"));
  }, [isAuthDisabled, searchParams]);

  return <main className="ib-auth"><p className="ib-auth-redirect">正在前往身份服务注册…</p></main>;
}
