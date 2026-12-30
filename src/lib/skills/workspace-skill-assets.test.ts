import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { stageWorkspaceSkillAssets } from "./workspace-skill-assets";

const sandboxes: string[] = [];

afterEach(() => {
  while (sandboxes.length > 0) {
    fs.rmSync(sandboxes.pop()!, { recursive: true, force: true });
  }
});

function workspace(): { cwd: string; root: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-skill-assets-"));
  sandboxes.push(root);
  const cwd = path.join(root, "project");
  fs.mkdirSync(cwd);
  return { cwd, root };
}

describe("stageWorkspaceSkillAssets", () => {
  it("stages a packaged skill with its script and references on first use", async () => {
    const { cwd, root } = workspace();

    await stageWorkspaceSkillAssets("aigc-reduce", cwd, root);

    const staged = path.join(cwd, ".skills", "aigc-reduce");
    expect(fs.existsSync(path.join(staged, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(staged, "scripts", "aigc_scan.py"))).toBe(true);
    expect(fs.existsSync(path.join(staged, "references", "protected-spans.md"))).toBe(true);
  });

  it("does not stage skills that ship without bundled assets", async () => {
    const { cwd, root } = workspace();

    await stageWorkspaceSkillAssets("paper-search", cwd, root);

    expect(fs.existsSync(path.join(cwd, ".skills"))).toBe(false);
  });
});
