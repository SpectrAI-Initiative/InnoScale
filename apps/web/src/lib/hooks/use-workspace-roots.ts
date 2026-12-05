import { useEffect, useState } from "react";
import { normalizeWorkspaceBrowseSettings, type WorkspaceBrowseSettingsResponse } from "@/lib/workspace-settings";

/** Roots the "new workspace" dialogs may browse, from `/api/settings`. Empty when the call fails. */
export function useWorkspaceRoots(): string[] {
  const [roots, setRoots] = useState<string[]>([]);

  useEffect(() => {
    let canceled = false;
    fetch("/api/settings")
      .then((res) => res.json())
      .then((data: WorkspaceBrowseSettingsResponse) => {
        if (!canceled) setRoots(normalizeWorkspaceBrowseSettings(data).workspaceRoots);
      })
      .catch(() => {
        if (!canceled) setRoots([]);
      });
    return () => {
      canceled = true;
    };
  }, []);

  return roots;
}
