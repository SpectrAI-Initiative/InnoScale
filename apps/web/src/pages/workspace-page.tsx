import { useParams } from "react-router";
import { WorkspaceScreen } from "@/components/shell/workspace-screen";
import { useTranslations } from "@/i18n";
import { useWorkspaceRoots } from "@/lib/hooks/use-workspace-roots";
import { useWorkspace } from "@/lib/hooks/use-workspaces";

export function WorkspacePage() {
  const { workspaceId = "" } = useParams<{ workspaceId: string }>();
  const t = useTranslations("shell");
  const { workspace, isLoading } = useWorkspace(workspaceId);
  const roots = useWorkspaceRoots();

  if (isLoading) {
    return <main className="grid h-screen place-items-center text-sm text-[#8A8A92]">{t("loading")}</main>;
  }

  if (!workspace) {
    return <main className="grid h-screen place-items-center text-sm text-[#8A8A92]">{t("workspaceMissing")}</main>;
  }

  return <WorkspaceScreen workspace={workspace} workspaceRoots={roots} />;
}
