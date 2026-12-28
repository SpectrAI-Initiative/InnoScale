import { and, desc, eq, isNull, ne, or } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyReply } from "fastify";
import { parseSkillRow } from "@/lib/db/skills-utils";
import { ensureProjectDefaultSkills } from "@/lib/db/default-skills";
import { insertSkill, parseSkillMd } from "@/lib/db/skills-insert";
import { db } from "@/lib/db";
import { skills } from "@/lib/db/schema";
import {
  getGitHubFallbackSlug,
  isGitHubUrl,
  parseGitHubUrl,
} from "@/lib/skills/github-import";
import {
  batchProcess,
  fetchRaw,
  MAX_FETCH_BYTES,
  resolveGitHubRepo,
  type PreviewSkillItem,
} from "@/lib/skills/github-fetch";
import { parseClawHubUrl } from "@/lib/utils/clawhub";
import { parseSkillCommunityUrl } from "@/lib/utils/skill-community";
import { skillToMarkdown } from "@/lib/utils/skill-md";
import { slugify } from "@/lib/utils/slugify";
import { getOwnerUserIdForWrite } from "@/lib/auth/workspace-access";
import type { SkillExportData } from "@/types";
import { ownedSkillFilter, requireSkillRow } from "./access";
import { readJson, requireUser, requireWorkspace, sendError, sendJson, type ProductRouteOptions } from "./http";

const CLAWHUB_BASE = process.env.CLAWHUB_API_BASE || "https://clawhub.ai";

function skillFailure(reply: FastifyReply, error: unknown, fallback: string) {
  const message = error instanceof Error ? error.message : fallback;
  const status = message.includes("Access denied") ? 403 : 500;
  if (error instanceof Error && error.message.includes("UNIQUE constraint failed")) {
    return sendError(reply, "A skill with this slug already exists in the same scope", 409);
  }
  if (error instanceof Error && /duplicate entry/i.test(error.message)) {
    return sendError(reply, "A skill with this slug already exists in the same scope", 409);
  }
  return sendError(reply, message, status);
}

function isPrivateOrInternalHost(hostname: string): boolean {
  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "0.0.0.0" ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    hostname.startsWith("169.254.")
  ) {
    return true;
  }

  const m172 = hostname.match(/^172\.(\d+)\./);
  if (m172) {
    const octet = parseInt(m172[1], 10);
    if (octet >= 16 && octet <= 31) return true;
  }

  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    /^fe[89ab]/i.test(lower) ||
    lower.startsWith("::ffff:127.") ||
    lower.startsWith("::ffff:10.") ||
    lower.startsWith("::ffff:192.168.") ||
    lower.startsWith("::ffff:169.254.")
  ) {
    return true;
  }

  const m172mapped = lower.match(/^::ffff:172\.(\d+)\./);
  if (m172mapped) {
    const octet = parseInt(m172mapped[1], 10);
    if (octet >= 16 && octet <= 31) return true;
  }

  if (hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    return true;
  }

  return false;
}

function validateSkillData(data: unknown): data is SkillExportData {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return (
    typeof d.name === "string" &&
    d.name.length > 0 &&
    typeof d.slug === "string" &&
    d.slug.length > 0 &&
    typeof d.systemPrompt === "string" &&
    d.systemPrompt.length > 0
  );
}

export const skillsPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.get("/api/skills", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;

      const workspaceId = queryString(request.query, "workspaceId");
      if (workspaceId) {
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;
      }

      await ensureProjectDefaultSkills();

      const scope = workspaceId
        ? or(isNull(skills.workspaceId), eq(skills.workspaceId, workspaceId))
        : isNull(skills.workspaceId);
      const allSkills = await db
        .select()
        .from(skills)
        .where(and(scope, ownedSkillFilter(auth)))
        .orderBy(desc(skills.createdAt));

      return sendJson(reply, 200, allSkills.map(parseSkillRow));
    } catch (error) {
      return skillFailure(reply, error, "Failed to list skills");
    }
  });

  app.get("/api/skills/:skillId", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const { skillId } = request.params as { skillId: string };
      const skill = await requireSkillRow(auth, skillId, reply);
      if (!skill) return;
      return sendJson(reply, 200, parseSkillRow(skill));
    } catch (error) {
      return skillFailure(reply, error, "Failed to get skill");
    }
  });

  // 导出技能为 SKILL.md（从 main 分支搬运，对齐后端 API 契约）
  app.get("/api/skills/:skillId/export", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const { skillId } = request.params as { skillId: string };
      const row = await requireSkillRow(auth, skillId, reply);
      if (!row) return;
      const skillData = parseSkillRow(row) as unknown as Record<string, unknown>;
      const markdown = skillToMarkdown(skillData as Parameters<typeof skillToMarkdown>[0]);
      reply.header("Content-Type", "text/markdown; charset=utf-8");
      reply.header("Content-Disposition", `attachment; filename="${row.slug || "SKILL"}.md"`);
      return reply.code(200).send(markdown);
    } catch (error) {
      return skillFailure(reply, error, "Failed to export skill");
    }
  });

  app.patch("/api/skills/:skillId", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const { skillId } = request.params as { skillId: string };
      const currentSkill = await requireSkillRow(auth, skillId, reply);
      if (!currentSkill) return;
      const body = await readJson<Record<string, unknown>>(request);

      const updateData: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
      };

      if (body.name !== undefined) updateData.name = body.name;
      if (body.slug !== undefined) {
        const normalizedSlug = slugify(String(body.slug));
        if (!normalizedSlug) {
          return sendError(reply, "Invalid slug: slug must contain at least one alphanumeric character after normalization", 400);
        }

        const duplicate = await db
          .select()
          .from(skills)
          .where(
            and(
              eq(skills.slug, normalizedSlug),
              ne(skills.id, skillId),
              currentSkill.workspaceId
                ? eq(skills.workspaceId, currentSkill.workspaceId)
                : isNull(skills.workspaceId),
            ),
          )
          .limit(1);

        if (duplicate.length > 0) {
          return sendError(reply, "A skill with this slug already exists in the same scope", 409);
        }

        updateData.slug = normalizedSlug;
      }
      if (body.description !== undefined) updateData.description = body.description;
      if (body.systemPrompt !== undefined) updateData.systemPrompt = body.systemPrompt;
      if (body.steps !== undefined) updateData.steps = body.steps ? JSON.stringify(body.steps) : null;
      if (body.allowedTools !== undefined) {
        updateData.allowedTools = body.allowedTools ? JSON.stringify(body.allowedTools) : null;
      }
      if (body.parameters !== undefined) {
        updateData.parameters = body.parameters ? JSON.stringify(body.parameters) : null;
      }
      if (body.isEnabled !== undefined) updateData.isEnabled = body.isEnabled;

      await db.update(skills).set(updateData).where(eq(skills.id, skillId));

      const updated = await db.select().from(skills).where(eq(skills.id, skillId)).limit(1);
      if (updated.length === 0) return sendError(reply, "Skill not found", 404);
      return sendJson(reply, 200, parseSkillRow(updated[0]));
    } catch (error) {
      return skillFailure(reply, error, "Failed to update skill");
    }
  });

  app.post("/api/skills/import/preview", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = await readJson<{ url?: unknown }>(request);
      const url = body.url;
      if (!url || typeof url !== "string") {
        return sendError(reply, "Missing 'url' in request body", 400);
      }
      if (!isGitHubUrl(url)) {
        return sendError(reply, "Only GitHub URLs are supported for preview", 400);
      }

      const resolved = await resolveGitHubRepo(url);
      if (!resolved) {
        return sendError(
          reply,
          "No skills found in this GitHub repository. Expected SKILL.md, commands/*.md, or agents/*.md files.",
          400,
        );
      }

      if (resolved.singleFile) {
        const parsed = parseSkillMd(resolved.singleFile.content, resolved.singleFile.fallbackSlug);
        if (!parsed) return sendError(reply, "Failed to parse skill file", 400);
        return sendJson(reply, 200, {
          singleFile: true,
          skills: [
            {
              path: resolved.singleFile.path,
              fallbackSlug: resolved.singleFile.fallbackSlug,
              name: parsed.name,
              slug: parsed.slug,
              description: parsed.description || null,
            },
          ],
          branch: resolved.branch,
          owner: resolved.owner,
          repo: resolved.repo,
        });
      }

      const previewItems: PreviewSkillItem[] = [];
      await batchProcess(resolved.contentFiles, 5, async (file) => {
        try {
          const content = await fetchRaw(resolved.owner, resolved.repo, resolved.branch, file.path);
          if (!content) return;
          const parsed = parseSkillMd(content, file.fallbackSlug);
          if (!parsed) return;
          previewItems.push({
            path: file.path,
            fallbackSlug: file.fallbackSlug,
            name: parsed.name,
            slug: parsed.slug,
            description: parsed.description || null,
          });
        } catch {
          // Skip files that can't be fetched or parsed.
        }
      });
      previewItems.sort((a, b) => a.name.localeCompare(b.name));
      return sendJson(reply, 200, {
        singleFile: false,
        skills: previewItems,
        branch: resolved.branch,
        owner: resolved.owner,
        repo: resolved.repo,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to preview skills";
      return sendError(reply, message, 500);
    }
  });

  app.post("/api/skills/import", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = await readJson<{
        url?: string;
        skill?: unknown;
        workspaceId?: string;
        paths?: unknown;
        branch?: string;
      }>(request);
      const { url, skill: skillData, workspaceId, paths, branch } = body;

      if (workspaceId) {
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;
      }

      const ownerUserId = getOwnerUserIdForWrite(auth);

      if (url && isGitHubUrl(url) && Array.isArray(paths) && branch) {
        const gh = parseGitHubUrl(url);
        if (!gh) return sendError(reply, "Could not parse GitHub URL", 400);

        let imported = 0;
        let failed = 0;
        const importedNames: string[] = [];
        await batchProcess(paths as string[], 3, async (filePath: string) => {
          try {
            const content = await fetchRaw(gh.owner, gh.repo, branch, filePath);
            if (!content) {
              failed++;
              return;
            }
            const fallbackSlug = getGitHubFallbackSlug(filePath, gh.repo);
            const parsed = parseSkillMd(content, fallbackSlug);
            if (!parsed) {
              failed++;
              return;
            }
            const id = await insertSkill(parsed, workspaceId || null, ownerUserId);
            if (id) {
              imported++;
              importedNames.push(parsed.name);
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        });
        return sendJson(reply, 201, { batch: true, imported, failed, skills: importedNames });
      }

      if (url && isGitHubUrl(url)) {
        const resolved = await resolveGitHubRepo(url);
        if (!resolved) {
          return sendError(
            reply,
            "No skills found in this GitHub repository. Expected SKILL.md, commands/*.md, or agents/*.md files.",
            400,
          );
        }

        if (resolved.singleFile) {
          const parsed = parseSkillMd(resolved.singleFile.content, resolved.singleFile.fallbackSlug);
          if (!parsed) return sendError(reply, "Failed to parse skill file", 400);
          const id = await insertSkill(parsed, workspaceId || null, ownerUserId);
          if (!id) return sendError(reply, "Failed to create skill", 500);
          const skill = await db.select().from(skills).where(eq(skills.id, id)).limit(1);
          return sendJson(reply, 201, {
            batch: true,
            imported: 1,
            failed: 0,
            skills: [parseSkillRow(skill[0])],
          });
        }

        let imported = 0;
        let failed = 0;
        const importedNames: string[] = [];
        await batchProcess(resolved.contentFiles, 3, async (file) => {
          try {
            const content = await fetchRaw(resolved.owner, resolved.repo, resolved.branch, file.path);
            if (!content) {
              failed++;
              return;
            }
            const parsed = parseSkillMd(content, file.fallbackSlug);
            if (!parsed) {
              failed++;
              return;
            }
            const id = await insertSkill(parsed, workspaceId || null, ownerUserId);
            if (id) {
              imported++;
              importedNames.push(parsed.name);
            } else {
              failed++;
            }
          } catch {
            failed++;
          }
        });
        return sendJson(reply, 201, { batch: true, imported, failed, skills: importedNames });
      }

      let importData: unknown;
      if (url) {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== "https:") return sendError(reply, "Only HTTPS URLs are allowed", 400);
          if (isPrivateOrInternalHost(parsed.hostname)) {
            return sendError(reply, "URLs pointing to private or internal addresses are not allowed", 400);
          }
        } catch {
          return sendError(reply, "Invalid URL", 400);
        }

        const res = await fetch(url, {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
          redirect: "manual",
        });
        if (res.status >= 300 && res.status < 400) {
          return sendError(reply, "URL redirects are not allowed for security reasons", 400);
        }
        if (!res.ok) return sendError(reply, `Failed to fetch URL: ${res.status} ${res.statusText}`, 400);
        const contentLengthHeader = res.headers.get("content-length");
        if (contentLengthHeader) {
          const contentLength = Number.parseInt(contentLengthHeader, 10);
          if (!Number.isNaN(contentLength) && contentLength > MAX_FETCH_BYTES) {
            return sendError(reply, "Response too large", 400);
          }
        }
        try {
          const bodyText = await res.text();
          if (bodyText.length > MAX_FETCH_BYTES) return sendError(reply, "Response too large", 400);
          importData = JSON.parse(bodyText);
        } catch {
          return sendError(reply, "URL did not return valid JSON", 400);
        }
      } else if (skillData) {
        importData = skillData;
      } else {
        return sendError(reply, "Missing 'url' or 'skill' in request body", 400);
      }

      if (!validateSkillData(importData)) {
        return sendError(reply, "Invalid skill definition: missing required fields (name, slug, systemPrompt)", 400);
      }
      const id = await insertSkill(importData, workspaceId || null, ownerUserId);
      if (!id) return sendError(reply, "Failed to create skill", 500);
      const skill = await db.select().from(skills).where(eq(skills.id, id)).limit(1);
      return sendJson(reply, 201, parseSkillRow(skill[0]));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Failed to import skill";
      return sendError(reply, message, 500);
    }
  });

  app.post("/api/skills/clawhub-import", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = await readJson<{ url?: string; slug?: string; workspaceId?: string | null }>(request);
      const { url, slug: slugOverride, workspaceId } = body;

      if (workspaceId) {
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;
      }
      if (!url || typeof url !== "string") return sendError(reply, "Missing required field: url", 400);

      const parsed = parseClawHubUrl(url.trim());
      if (!parsed) {
        return sendError(
          reply,
          "Invalid ClawHub URL. Expected format: https://clawhub.ai/owner/skill-name or owner/skill-name",
          400,
        );
      }

      const { owner, skillName } = parsed;
      const fallbackSlug = slugOverride?.trim() || skillName;
      const fetchUrls = [
        `${CLAWHUB_BASE}/api/skills/${owner}/${skillName}/raw`,
        `${CLAWHUB_BASE}/${owner}/${skillName}/raw/SKILL.md`,
        `${CLAWHUB_BASE}/${owner}/${skillName}/SKILL.md`,
      ];
      const results = await Promise.allSettled(
        fetchUrls.map((fetchUrl) =>
          fetch(fetchUrl, {
            signal: AbortSignal.timeout(15_000),
            redirect: "manual",
            headers: { Accept: "text/plain, text/markdown, application/json" },
          }).then(async (res) => {
            if (!res.ok) return null;
            const text = await res.text();
            return text.trim() || null;
          }),
        ),
      );
      const content = results.map((result) => (result.status === "fulfilled" ? result.value : null)).find((value) => value != null) ?? null;
      if (!content) return sendError(reply, `No skill definition found at ClawHub: ${owner}/${skillName}`, 404);

      let skillData: SkillExportData | null = null;
      try {
        const json = JSON.parse(content) as Record<string, unknown>;
        if (json.name && json.systemPrompt) {
          skillData = {
            name: String(json.name),
            slug: typeof json.slug === "string" ? json.slug : fallbackSlug,
            description: typeof json.description === "string" ? json.description : null,
            systemPrompt: String(json.systemPrompt),
            steps: (json.steps as SkillExportData["steps"]) ?? null,
            allowedTools: (json.allowedTools as SkillExportData["allowedTools"]) ?? null,
            parameters: (json.parameters as SkillExportData["parameters"]) ?? null,
          };
        }
      } catch {
        // Not JSON; try markdown below.
      }
      if (!skillData) skillData = parseSkillMd(content, fallbackSlug);
      if (!skillData || !skillData.name || !skillData.systemPrompt) {
        return sendError(reply, "Could not parse skill definition from ClawHub response", 400);
      }
      if (slugOverride?.trim()) skillData.slug = slugOverride.trim();

      const insertedId = await insertSkill(skillData, workspaceId || null, getOwnerUserIdForWrite(auth));
      if (!insertedId) return sendError(reply, "Failed to save skill to database", 500);
      const [row] = await db.select().from(skills).where(eq(skills.id, insertedId)).limit(1);
      if (!row) return sendError(reply, "Skill inserted but could not be retrieved", 500);
      return sendJson(reply, 201, parseSkillRow(row));
    } catch (error) {
      request.log.error({ err: error }, "clawhub-import failed");
      return sendError(reply, "Internal server error", 500);
    }
  });

  // 技能社区导入（从 main 分支搬运，对齐后端 API 契约）
  app.post("/api/skills/skill-community-import", async (request, reply) => {
    try {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const body = await readJson<{ url?: string; slug?: string; workspaceId?: string | null }>(request);
      const { url, slug: slugOverride, workspaceId } = body;
      if (workspaceId) {
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;
      }
      if (!url || typeof url !== "string") return sendError(reply, "Missing required field: url", 400);

      const parsed = parseSkillCommunityUrl(url.trim());
      if (!parsed) {
        return sendError(reply, "Invalid skill URL. Expected format: owner/skill-name", 400);
      }

      const configuredBase = process.env.SKILL_COMMUNITY_API_BASE?.trim();
      if (!configuredBase) return sendError(reply, "技能社区地址尚未配置", 503);
      const base = new URL(configuredBase);
      if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash) {
        return sendError(reply, "技能社区地址配置无效", 503);
      }
      if (url.includes("://") && new URL(url.trim()).origin !== base.origin) {
        return sendError(reply, "请选择已配置的技能社区，或填写 owner/skill-name", 400);
      }

      const { owner, skillName } = parsed;
      const fallbackSlug = slugOverride?.trim() || skillName;
      const endpoint = base.href.replace(/\/$/, "");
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
            headers: { Accept: "text/plain, text/markdown, application/json" },
          }).then(async (res) => {
            if (!res.ok || !res.body) return null;
            const text = await res.text();
            return text.trim() || null;
          }),
        ),
      );
      const content = results.map((r) => (r.status === "fulfilled" ? r.value : null)).find((v) => v != null) ?? null;
      if (!content) return sendError(reply, `No skill definition found in the skill community: ${owner}/${skillName}`, 404);

      let skillData: SkillExportData | null = null;
      try {
        const json = JSON.parse(content) as Record<string, unknown>;
        if (typeof json.name === "string" && typeof json.systemPrompt === "string") {
          skillData = {
            name: json.name,
            slug: typeof json.slug === "string" ? json.slug : fallbackSlug,
            description: typeof json.description === "string" ? json.description : null,
            systemPrompt: json.systemPrompt,
            steps: (json.steps as SkillExportData["steps"]) ?? null,
            allowedTools: (json.allowedTools as SkillExportData["allowedTools"]) ?? null,
            parameters: (json.parameters as SkillExportData["parameters"]) ?? null,
          };
        }
      } catch {
        // Not JSON; try markdown below.
      }
      if (!skillData && !/^\s*[<{\[]/.test(content)) skillData = parseSkillMd(content, fallbackSlug);
      if (!skillData || !skillData.name || !skillData.systemPrompt) {
        return sendError(reply, "Could not parse skill definition from skill community response", 400);
      }
      if (slugOverride?.trim()) skillData.slug = slugOverride.trim();

      const insertedId = await insertSkill(skillData, workspaceId || null, getOwnerUserIdForWrite(auth));
      if (!insertedId) return sendError(reply, "Failed to save skill to database", 500);
      const [row] = await db.select().from(skills).where(eq(skills.id, insertedId)).limit(1);
      if (!row) return sendError(reply, "Skill inserted but could not be retrieved", 500);
      return sendJson(reply, 201, parseSkillRow(row));
    } catch (error) {
      request.log.error({ err: error }, "skill-community-import failed");
      return sendError(reply, "Internal server error", 500);
    }
  });
};

function queryString(query: unknown, name: string): string | null {
  if (!query || typeof query !== "object") return null;
  const value = (query as Record<string, unknown>)[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}
