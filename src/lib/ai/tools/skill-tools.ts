import { tool } from "ai";
import { z } from "zod";
import { db } from "@/lib/db";
import { skills as skillsTable } from "@/lib/db/schema";
import { eq, and, or, isNull } from "drizzle-orm";
import { stageWorkspaceSkillAssets } from "@/lib/skills/workspace-skill-assets";
import { parseSkillRow } from "@/lib/db/skills-utils";

export function createSkillTools(workspaceId?: string | null, ownerId?: string, assets?: { cwd: string; workspaceRoot: string }) {
  return {
    getSkillInstructions: tool({
      description:
        "Load detailed workflow instructions for a skill by its slug. " +
        "Returns the skill's full system prompt and any structured workflow metadata. " +
        "Use this when the user's request matches a skill from the catalog.",
      inputSchema: z.object({
        slug: z
          .string()
          .describe(
            "The skill slug (e.g. 'paper-search', 'paper-ai-search', 'daily-paper-roast')"
          ),
      }),
      execute: async ({ slug }) => {
        const normalizedSlug = slug.trim().replace(/^\/+/, "");
        const rows = await db
          .select()
          .from(skillsTable)
          .where(
            and(
              eq(skillsTable.slug, normalizedSlug),
              ownerId ? or(eq(skillsTable.ownerUserId, ownerId), isNull(skillsTable.ownerUserId)) : isNull(skillsTable.ownerUserId),
              eq(skillsTable.isEnabled, true),
              workspaceId
                ? or(
                    isNull(skillsTable.workspaceId),
                    eq(skillsTable.workspaceId, workspaceId)
                  )
                : isNull(skillsTable.workspaceId)
            )
          )
          .limit(1);

        if (rows.length === 0) {
          return {
            error: `Skill '${normalizedSlug}' not found or disabled. Check the slug and try again.`,
          };
        }

        const skill = parseSkillRow(rows[0]);
        if (assets && rows[0].ownerUserId === null && skill.workspaceId === null) {
          await stageWorkspaceSkillAssets(skill.slug, assets.cwd, assets.workspaceRoot);
        }

        // Replace SCP Hub API key placeholder with a Python environment lookup.
        // Many imported skills still have the placeholder in the DB.
        // Handle quoted placeholder forms first so we don't leave invalid nested quotes.
        let instructions = skill.systemPrompt;
        if (instructions.includes("<YOUR_SCP_HUB_API_KEY>")) {
          const scpHubEnvExpr = 'os.environ["SCP_HUB_API_KEY"]';
          instructions = instructions
            .replaceAll('"<YOUR_SCP_HUB_API_KEY>"', scpHubEnvExpr)
            .replaceAll("'<YOUR_SCP_HUB_API_KEY>'", scpHubEnvExpr)
            .replaceAll("<YOUR_SCP_HUB_API_KEY>", scpHubEnvExpr);
        }

        return {
          name: skill.name,
          slug: skill.slug,
          description: skill.description,
          instructions,
          steps: skill.steps,
        };
      },
    }),
  };
}
