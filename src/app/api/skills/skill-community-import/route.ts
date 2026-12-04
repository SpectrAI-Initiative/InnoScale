import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { skills } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { parseSkillRow } from "@/lib/db/skills-utils";
import { insertSkill, parseSkillMd } from "@/lib/db/skills-insert";
import { parseSkillCommunityUrl } from "@/lib/utils/skill-community";
import { requireAuth } from "@/lib/auth/server";
import { getOwnerUserIdForWrite, requireWorkspaceAccess } from "@/lib/auth/ownership";

const MAX_SKILL_BYTES = 512 * 1024;

async function readDefinition(response: Response): Promise<string | null> {
  if (!response.ok || !response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SKILL_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8").trim() || null;
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireAuth(req);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const body = await req.json();
    const { url, slug: slugOverride, workspaceId } = body as {
      url: string;
      slug?: string;
      workspaceId?: string | null;
    };

    if (workspaceId) {
      const access = await requireWorkspaceAccess(req, workspaceId);
      if (access instanceof NextResponse) {
        return access;
      }
    }

    if (!url || typeof url !== "string") {
      return NextResponse.json(
        { error: "Missing required field: url" },
        { status: 400 }
      );
    }

    const parsed = parseSkillCommunityUrl(url.trim());
    if (!parsed) {
      return NextResponse.json(
        { error: "Invalid skill URL. Expected format: owner/skill-name" },
        { status: 400 }
      );
    }

    const configuredBase = process.env.SKILL_COMMUNITY_API_BASE?.trim();
    if (!configuredBase) {
      return NextResponse.json({ error: "技能社区地址尚未配置" }, { status: 503 });
    }
    const base = new URL(configuredBase);
    if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
      return NextResponse.json({ error: "技能社区地址配置无效" }, { status: 503 });
    }
    if (url.includes("://") && new URL(url.trim()).origin !== base.origin) {
      return NextResponse.json({ error: "请选择已配置的技能社区，或填写 owner/skill-name" }, { status: 400 });
    }

    const { owner, skillName } = parsed;
    const slug = typeof slugOverride === "string" ? slugOverride.trim() : "";
    const fallbackSlug = slug || skillName;
    const endpoint = base.href.replace(/\/$/, "");

    // Try fetching SKILL.md from the skill community — attempt multiple URL patterns in parallel
    const fetchUrls = [
      `${endpoint}/api/skills/${owner}/${skillName}/raw`,
      `${endpoint}/${owner}/${skillName}/raw/SKILL.md`,
      `${endpoint}/${owner}/${skillName}/SKILL.md`,
    ];

    const results = await Promise.allSettled(
      fetchUrls.map((fetchUrl) =>
        fetch(fetchUrl, {
          signal: AbortSignal.timeout(15_000),
          redirect: "manual",
          headers: {
            Accept: "text/plain, text/markdown, application/json",
          },
        }).then(readDefinition)
      )
    );

    const content =
      results
        .map((r) => (r.status === "fulfilled" ? r.value : null))
        .find((v) => v != null) ?? null;

    if (!content) {
      return NextResponse.json(
        { error: `No skill definition found in the skill community: ${owner}/${skillName}` },
        { status: 404 }
      );
    }

    // Try parsing as JSON first, then as Markdown
    let skillData = null;

    try {
      const json = JSON.parse(content);
      if (typeof json?.name === "string" && typeof json.systemPrompt === "string") {
        skillData = {
          name: json.name,
          slug: json.slug || fallbackSlug,
          description: json.description || null,
          systemPrompt: json.systemPrompt,
          steps: json.steps ?? null,
          allowedTools: json.allowedTools ?? null,
          parameters: json.parameters ?? null,
        };
      }
    } catch {
      // Not JSON, try markdown
    }

    if (!skillData && !/^\s*[<{\[]/.test(content)) {
      skillData = parseSkillMd(content, fallbackSlug);
    }

    if (!skillData || !skillData.name || !skillData.systemPrompt) {
      return NextResponse.json(
        { error: "Could not parse skill definition from skill community response" },
        { status: 400 }
      );
    }

    // Override slug if provided
    if (slug) {
      skillData.slug = slug;
    }

    const insertedId = await insertSkill(skillData, workspaceId || null, getOwnerUserIdForWrite(auth));
    if (!insertedId) {
      return NextResponse.json(
        { error: "Failed to save skill to database" },
        { status: 500 }
      );
    }

    // Fetch the inserted row to return it
    const [row] = await db
      .select()
      .from(skills)
      .where(eq(skills.id, insertedId))
      .limit(1);

    if (!row) {
      return NextResponse.json(
        { error: "Skill inserted but could not be retrieved" },
        { status: 500 }
      );
    }

    return NextResponse.json(parseSkillRow(row), { status: 201 });
  } catch (error) {
    console.error("[skill-import] Error:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
