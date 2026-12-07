import { describe, expect, it } from "vitest";
import type { Workspace } from "@/types";
import { latestWorkspacePath, pathAfterWorkspaceDelete } from "./landing";

function workspace(id: string, lastOpenedAt: string): Workspace {
  return {
    id,
    name: id,
    folderPath: `/work/${id}`,
    description: null,
    isGitRepo: false,
    gitRemoteUrl: null,
    lastOpenedAt,
    createdAt: lastOpenedAt,
    updatedAt: lastOpenedAt,
  };
}

describe("workspace landing", () => {
  const older = workspace("older", "2026-01-01T00:00:00.000Z");
  const newer = workspace("a/b", "2026-06-01T00:00:00.000Z");

  it("opens the most recently used workspace", () => {
    expect(latestWorkspacePath([older, newer])).toBe("/workspace/a%2Fb");
  });

  it("has nowhere to open when the list is empty", () => {
    expect(latestWorkspacePath([])).toBeNull();
  });

  it("opens the remaining workspace after the current one is deleted", () => {
    expect(pathAfterWorkspaceDelete([older, newer], newer.id)).toBe("/workspace/older");
  });

  it("returns to the create-workspace home when the last workspace is deleted", () => {
    expect(pathAfterWorkspaceDelete([newer], newer.id)).toBe("/");
  });
});
