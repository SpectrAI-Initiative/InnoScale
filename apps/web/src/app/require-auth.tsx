import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router";
import { useTranslations } from "@/i18n";
import { useAuthUser } from "@/lib/hooks/use-auth";

/**
 * Client-side stand-in for the Next proxy gate (src/proxy.ts). The HTML is now
 * static and served to everyone, so the app checks `/api/auth/me` before it
 * shows a page and sends anonymous visitors to the same login entry, carrying
 * `next` so they land back where they started.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { user, isAuthDisabled, isLoading } = useAuthUser();
  const location = useLocation();
  const t = useTranslations("shell");

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">{t("loading")}</main>;
  }

  if (!isAuthDisabled && !user) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?next=${encodeURIComponent(next)}`} replace />;
  }

  return children;
}
