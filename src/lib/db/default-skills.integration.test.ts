import { promises as fs } from "fs";
import path from "path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { SETUP_TIMEOUT_MS, describeMysql, setUpTestDatabase } from "./test-mysql";

/**
 * The built-in skill sync against a real MySQL schema and the real skills/
 * directory that ships with the application. Runs only when TEST_DATABASE_URL
 * is set (see ./test-mysql.ts).
 */
describeMysql("built-in skill sync (MySQL)", () => {
  let dbModule: typeof import("./index");
  let schema: typeof import("./schema");

  const skillsDir = path.join(process.cwd(), "skills");

  /** A fresh module instance: the sync keeps a successful run for the process lifetime. */
  async function syncAgain(): Promise<void> {
    vi.resetModules();
    const { ensureProjectDefaultSkills } = await import("./default-skills");
    await ensureProjectDefaultSkills();
  }

  async function globalSkills() {
    return dbModule.db.select().from(schema.skills).where(isNull(schema.skills.workspaceId));
  }

  beforeAll(async () => {
    await setUpTestDatabase("defaultskills");
    dbModule = await import("./index");
    schema = await import("./schema");
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await dbModule?.closeDb();
  });

  it("installs every bundled skill directory as an enabled global skill", async () => {
    await syncAgain();

    const entries = await fs.readdir(skillsDir, { withFileTypes: true });
    const bundled = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await fs.access(path.join(skillsDir, entry.name, "SKILL.md")).then(() => true, () => false)) {
        bundled.push(entry.name);
      }
    }

    const rows = await globalSkills();
    expect(rows).toHaveLength(bundled.length);
    expect(rows.every((row) => row.ownerUserId === null && row.isEnabled)).toBe(true);
  }, 120_000);

  it("reads aigc-reduce from its SKILL.md into a library entry", async () => {
    const [row] = await globalSkills().then((rows) => rows.filter((r) => r.slug === "aigc-reduce"));

    expect(row).toMatchObject({ slug: "aigc-reduce", name: "aigc-reduce", workspaceId: null, isEnabled: true });
    expect(row.description).toMatch(/^减少学术论文的 AI 味/);
    expect(row.systemPrompt).toContain("## 诚信边界");
    expect(row.systemPrompt).toContain("python3 .skills/aigc-reduce/scripts/aigc_scan.py");
  });

  it("leaves the rows untouched when nothing changed", async () => {
    const [before] = await dbModule.db.select({ updatedAt: schema.skills.updatedAt })
      .from(schema.skills).where(eq(schema.skills.slug, "aigc-reduce"));
    const countBefore = (await globalSkills()).length;

    await syncAgain();

    const [after] = await dbModule.db.select({ updatedAt: schema.skills.updatedAt })
      .from(schema.skills).where(eq(schema.skills.slug, "aigc-reduce"));
    expect(after.updatedAt).toBe(before.updatedAt);
    expect(await globalSkills()).toHaveLength(countBefore);
  }, 120_000);

  it("restores a row whose definition drifted from SKILL.md", async () => {
    await dbModule.db.update(schema.skills).set({ description: "stale copy" })
      .where(and(eq(schema.skills.slug, "aigc-reduce"), isNull(schema.skills.workspaceId)));

    await syncAgain();

    const [row] = await dbModule.db.select({ description: schema.skills.description })
      .from(schema.skills).where(eq(schema.skills.slug, "aigc-reduce"));
    expect(row.description).toMatch(/^减少学术论文的 AI 味/);
  }, 120_000);
});
