import { Link, useParams } from "react-router";
import { WorkspaceScreen } from "@/components/shell/workspace-screen";
import { useTranslations } from "@/i18n";
import { useWorkspaceRoots } from "@/lib/hooks/use-workspace-roots";
import { useWorkspace } from "@/lib/hooks/use-workspaces";

export function WorkspacePage() {
  const { workspaceId = "" } = useParams<{ workspaceId: string }>();
  const t = useTranslations("shell");
  const tCommon = useTranslations("common");
  const { workspace, isLoading } = useWorkspace(workspaceId);
  const roots = useWorkspaceRoots();

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-[#8A8A92]">{t("loading")}</main>;
  }

  if (!workspace) {
    return (
      <main className="flex h-screen flex-col items-center justify-center gap-3 text-sm text-[#8A8A92]">
        <p>{t("workspaceMissing")}</p>
        <Link to="/" className="underline underline-offset-4">{tCommon("back")}</Link>
      </main>
    );
  }

  return <WorkspaceScreen key={workspace.id} workspace={workspace} workspaceRoots={roots} />;
}
