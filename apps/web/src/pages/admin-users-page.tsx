import { Navigate, useLocation } from "react-router";
import { useTranslations } from "@/i18n";
import { UserManagementClient } from "@/components/admin/user-management-client";
import { useAuthUser } from "@/lib/hooks/use-auth";

/**
 * `/admin/users`: business roles and access, for administrators only. Accounts
 * themselves live in Keycloak. Same gate as the Next page had: no admin role, or
 * authentication disabled, means back to `/`, which opens the latest workspace.
 */
export function AdminUsersPage() {
  const { user, isAuthDisabled, isLoading } = useAuthUser();
  const location = useLocation();
  const t = useTranslations("shell");

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">{t("loading")}</main>;
  }

  if (isAuthDisabled || user?.role !== "admin") {
    return <Navigate to="/" replace state={{ from: location.pathname }} />;
  }

  return <UserManagementClient />;
}
