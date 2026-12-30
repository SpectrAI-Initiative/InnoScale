import { promises as fs } from "node:fs";
import path from "node:path";
import { resolvePathWithinRoots } from "@/lib/files/canonical-path";

export const PROJECT_SKILLS_DIRECTORY = path.join(process.cwd(), "skills");

const PACKAGED_SKILLS = new Set([
  "aigc-reduce",
  "citation-management",
  "experimental-design",
  "humanizer-paper",
  "research-figure",
  "scholar-ppt-cn",
]);

/** Materialize bundled scripts and references in the authorized working directory on first use. */
export async function stageWorkspaceSkillAssets(slug: string, cwd: string, workspaceRoot: string): Promise<void> {
  if (!PACKAGED_SKILLS.has(slug)) return;
  const directory = resolvePathWithinRoots(path.join(cwd, ".skills"), [workspaceRoot]);
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, slug);
  try {
    await fs.lstat(target);
    return; // Preserve any previously installed workspace copy.
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const staging = await fs.mkdtemp(path.join(directory, ".import-"));
  try {
    const source = path.join(PROJECT_SKILLS_DIRECTORY, slug);
    await fs.cp(source, staging, { recursive: true });
    try {
      await fs.rename(staging, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    }
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}
