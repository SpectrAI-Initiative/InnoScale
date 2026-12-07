import type { Workspace } from "@/types";

/** Most recently opened workspace. `lastOpenedAt` is an ISO timestamp. */
export function latestWorkspace(workspaces: readonly Workspace[]): Workspace | undefined {
  return [...workspaces].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt))[0];
}

/** Signed-in home sends someone who already has a workspace straight into it. */
export function latestWorkspacePath(workspaces: readonly Workspace[]): string | null {
  const latest = latestWorkspace(workspaces);
  return latest ? `/workspace/${encodeURIComponent(latest.id)}` : null;
}

/** After the open workspace is removed, open another one, or the create-workspace home. */
export function pathAfterWorkspaceDelete(workspaces: readonly Workspace[], deletedId: string): string {
  return latestWorkspacePath(workspaces.filter((workspace) => workspace.id !== deletedId)) ?? "/";
}
