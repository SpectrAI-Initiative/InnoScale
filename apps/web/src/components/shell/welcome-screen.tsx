import { FormEvent, useEffect, useState } from "react";
import { useTranslations } from "@/i18n";
import { toast } from "sonner";
import { useAuthUser } from "@/lib/hooks/use-auth";
import { useShellRouter } from "@/lib/shell/router";

interface WelcomeScreenProps {
  workspaceRoots: string[];
}

/**
 * First-workspace form. Shown only when the signed-in user has no workspace yet.
 * Someone who already has one never lands here: `/` opens the latest workspace.
 */
export function WelcomeScreen({ workspaceRoots }: WelcomeScreenProps) {
  const t = useTranslations("shell");
  const router = useShellRouter();
  const { user, isLoading: authLoading } = useAuthUser();
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!authLoading && !user) router.replace("/login");
  }, [authLoading, router, user]);

  if (authLoading) {
    return <main className="ib-onboard"><div className="ib-loading">{t("loading")}</div></main>;
  }
  if (!user) return null;

  const createFirst = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = String(form.get("name") || "").trim();
    const root = workspaceRoots[0];
    if (!name || !root) {
      toast.error(t("needWorkspaceRoot"));
      return;
    }
    setPending(true);
    try {
      const folderPath = `${root.replace(/[\\/]$/, "")}/${name}`;
      const mkdirRes = await fetch("/api/files/mkdir", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: folderPath }),
      });
      if (!mkdirRes.ok) {
        const err = await mkdirRes.json().catch(() => ({}));
        throw new Error(err.error || t("createFailed"));
      }
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, folderPath }),
      });
      if (!res.ok) throw new Error(t("createFailed"));
      const workspace = await res.json();
      router.push(`/workspace/${encodeURIComponent(workspace.id)}`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("createFailed"));
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="ib-onboard">
      <div className="ob-in">
        <h1 className="ob-title">创建你的 <span className="ob-grad">工作空间</span></h1>
        <form onSubmit={createFirst}>
          <div className="ob-sec">
            <div className="ob-secl">工作空间名称</div>
            <input className="ob-in-name" name="name" required maxLength={24} placeholder="例如：钙钛矿稳定性" />
          </div>
          <p className="ob-err">{workspaceRoots.length === 0 ? t("needWorkspaceRoot") : ""}</p>
          <button className="ob-btn" type="submit" disabled={pending || workspaceRoots.length === 0}>创建并进入</button>
        </form>
      </div>
    </main>
  );
}
