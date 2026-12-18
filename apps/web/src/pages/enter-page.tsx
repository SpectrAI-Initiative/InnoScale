import { AuthShell } from "@/components/auth/auth-shell";
import { GuestHome } from "@/components/shell/guest-home";
import { useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router";
import { apiRequest } from "@/api/http";
import { resolveRoleAwareRedirectPath } from "@/lib/auth/redirect-policy";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { useWorkspaces } from "@/lib/hooks/use-workspaces";
import { latestWorkspacePath } from "@/lib/workspaces/landing";

/**
 * `/enter`: nickname after registration, then the latest workspace.
 * Registration resume and first-workspace routing.
 */
export function EnterPage() {
  const [searchParams] = useSearchParams();
  const { user, isLoading, isAuthDisabled, mutate } = useAuthUser();
  const { workspaces, isLoading: workspacesLoading } = useWorkspaces();
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">正在进入…</main>;
  }
  if (isAuthDisabled) return <Navigate to="/" replace />;
  if (!user) return <Navigate to="/login?next=%2Fenter" replace />;

  const completing = searchParams.get("register") === "complete";
  const nextParam = searchParams.get("next");
  const next = completing && nextParam ? nextParam : "/enter";
  const destination = resolveRoleAwareRedirectPath(next, user.role, "/enter");
  const landing = destination === "/enter" ? "/" : destination;

  if (!user.name.trim()) {
    return (
      <NicknameForm
        destination={landing}
        error={error}
        saving={saving}
        onSubmit={async (name) => {
          setSaving(true);
          setError("");
          try {
            await apiRequest("/api/user/profile", { method: "PATCH", body: { name } });
            await mutate();
            window.location.replace(landing);
          } catch (failure) {
            setError(failure instanceof Error ? failure.message : "暂时无法保存昵称");
            setSaving(false);
          }
        }}
      />
    );
  }

  if (completing) return <Navigate to={landing} replace />;
  if (workspacesLoading) {
    return <main className="grid h-screen place-items-center text-sm text-muted-foreground">正在进入…</main>;
  }

  const latest = latestWorkspacePath(workspaces);
  if (latest) return <Navigate to={latest} replace />;
  return <Navigate to="/" replace />;
}

function NicknameForm({
  destination,
  error,
  saving,
  onSubmit,
}: {
  destination: string;
  error: string;
  saving: boolean;
  onSubmit: (name: string) => Promise<void>;
}) {
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (!name) return;
    await onSubmit(name);
  }

  return (
    <>
      <div inert><GuestHome /></div>
      <AuthShell overlay labelledBy="complete-registration-title">
        <h1 className="lgs-title" id="complete-registration-title">设置昵称</h1>
        <form className="lgs-formbody" onSubmit={submit} data-destination={destination}>
          <label className="lgs-label" htmlFor="register-name">昵称</label>
          <input id="register-name" name="name" autoComplete="nickname"
            maxLength={40} disabled={saving} required />
          {error && <p className="lgs-err" role="alert">{error}</p>}
          <button className="gld-primary" type="submit" disabled={saving}>
            {saving ? "正在保存…" : "继续"}
          </button>
        </form>
      </AuthShell>
    </>
  );
}
