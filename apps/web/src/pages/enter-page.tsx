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
    <main className="grid h-screen place-items-center bg-[#f5f5f4] px-4">
      <form
        className="w-full max-w-sm rounded-xl border border-border bg-card p-6 shadow-sm"
        onSubmit={submit}
        aria-labelledby="complete-registration-title"
        data-destination={destination}
      >
        <h1 className="mb-4 text-lg font-semibold" id="complete-registration-title">设置昵称</h1>
        <label className="mb-1 block text-sm" htmlFor="register-name">昵称</label>
        <input
          id="register-name"
          name="name"
          autoComplete="nickname"
          maxLength={40}
          disabled={saving}
          required
          className="mb-3 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        />
        {error ? <p className="mb-3 text-sm text-destructive" role="alert">{error}</p> : null}
        <button
          className="w-full rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground disabled:opacity-60"
          type="submit"
          disabled={saving}
        >
          {saving ? "正在保存…" : "继续"}
        </button>
      </form>
    </main>
  );
}
