import { WelcomeScreen } from "@/components/shell/welcome-screen";
import { useWorkspaceRoots } from "@/lib/hooks/use-workspace-roots";

export function HomePage() {
  const roots = useWorkspaceRoots();
  return <WelcomeScreen workspaceRoots={roots} />;
}
