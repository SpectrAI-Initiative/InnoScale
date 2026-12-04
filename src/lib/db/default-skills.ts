import { promises as fs } from "fs";
import path from "path";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/lib/db";
import { skills } from "@/lib/db/schema";
import { insertSkill, parseSkillMd } from "@/lib/db/skills-insert";
import { slugify } from "@/lib/utils/slugify";

const DEFAULT_SKILLS_DIR = path.join(process.cwd(), "skills");

let syncPromise: Promise<void> | null = null;

async function syncProjectDefaultSkillsImpl(): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(DEFAULT_SKILLS_DIR, {
      withFileTypes: true,
      encoding: "utf8",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }

  const skillDirs = entries.filter((entry) => entry.isDirectory());
  if (skillDirs.length === 0) {
    return;
  }

  const existingGlobalSkills = await db
    .select({
      id: skills.id,
      slug: skills.slug,
      name: skills.name,
      description: skills.description,
      systemPrompt: skills.systemPrompt,
      steps: skills.steps,
      allowedTools: skills.allowedTools,
      parameters: skills.parameters,
    })
    .from(skills)
    .where(isNull(skills.workspaceId));

  const existingBySlug = new Map(
    existingGlobalSkills.map((row) => [row.slug, row])
  );

  const seenSlugs = new Set<string>();
  for (const dir of skillDirs) {
    const skillMdPath = path.join(DEFAULT_SKILLS_DIR, dir.name, "SKILL.md");
    let content: string;

    try {
      content = await fs.readFile(skillMdPath, "utf-8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }

    const parsed = parseSkillMd(content, dir.name);
    if (!parsed) {
      continue;
    }

    const normalizedSlug = slugify(parsed.slug);
    if (!normalizedSlug || seenSlugs.has(normalizedSlug)) continue;
    seenSlugs.add(normalizedSlug);

    const existing = existingBySlug.get(normalizedSlug);
    if (!existing) {
      if (!(await insertSkill(parsed, null))) {
        throw new Error(`Could not install built-in skill: ${normalizedSlug}`);
      }
      continue;
    }

    const definition = {
      name: parsed.name,
      description: parsed.description || null,
      systemPrompt: parsed.systemPrompt,
      steps: parsed.steps ? JSON.stringify(parsed.steps) : null,
      allowedTools: parsed.allowedTools ? JSON.stringify(parsed.allowedTools) : null,
      parameters: parsed.parameters ? JSON.stringify(parsed.parameters) : null,
    };
    if ((Object.keys(definition) as (keyof typeof definition)[]).every(key => definition[key] === existing[key])) {
      continue;
    }
    await db.update(skills)
      .set({ ...definition, updatedAt: new Date().toISOString() })
      .where(and(eq(skills.id, existing.id), isNull(skills.workspaceId)));
  }
}

export function ensureProjectDefaultSkills(): Promise<void> {
  // The definitions ship with the application image. Keep successful syncs
  // for the process lifetime and let the next request retry genuine failures.
  syncPromise ??= syncProjectDefaultSkillsImpl().catch(error => {
    syncPromise = null;
    console.warn("[default-skills] Failed to sync project default skills:", error);
  });
  return syncPromise;
}
