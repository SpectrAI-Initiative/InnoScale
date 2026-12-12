import { promises as fs } from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";

// Only the parser runs here; nothing touches the database.
vi.mock("@/lib/db", () => ({ db: {} }));

import { parseSkillMd } from "./skills-insert";

describe("parseSkillMd on a built-in skill definition", () => {
  it.each(["argument-audit", "argument-analyst", "fallacy-detector", "formal-logic-solver"])(
    "reads the vendored %s skill into a usable library entry",
    async (slug) => {
      const content = await fs.readFile(path.join(process.cwd(), "skills", slug, "SKILL.md"), "utf8");

      const parsed = parseSkillMd(content, slug);

      expect(parsed?.slug).toBe(slug);
      expect(parsed?.name).toBe(slug);
      // The frontmatter parser reads flat single-line keys only: upstream's
      // folded `description: >` block would reach the library as the text ">".
      expect((parsed?.description ?? "").length).toBeGreaterThan(100);
      expect(parsed?.description).not.toMatch(/^\s*>/);
      expect(parsed?.systemPrompt?.length ?? 0).toBeGreaterThan(1000);
      expect(parsed?.systemPrompt).not.toContain("~/.claude");
    }
  );

  it("parses every bundled skill directory into a usable library entry", async () => {
    const root = path.join(process.cwd(), "skills");
    const entries = await fs.readdir(root, { withFileTypes: true });
    const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    expect(dirs.length).toBeGreaterThan(200);
    for (const slug of dirs) {
      const content = await fs.readFile(path.join(root, slug, "SKILL.md"), "utf8");
      const parsed = parseSkillMd(content, slug);
      // The library would show a folded `description: >` block as the text ">".
      expect(parsed, slug).not.toBeNull();
      expect(parsed?.slug, slug).toBe(slug);
      expect((parsed?.description ?? "").length, slug).toBeGreaterThan(7);
      expect(parsed?.description, slug).not.toMatch(/^\s*>/);
    }
  });

  it("reads the vendored aigc-reduce skill into a usable library entry", async () => {
    const content = await fs.readFile(path.join(process.cwd(), "skills", "aigc-reduce", "SKILL.md"), "utf8");

    const parsed = parseSkillMd(content, "aigc-reduce");

    expect(parsed?.slug).toBe("aigc-reduce");
    expect(parsed?.name).toBe("aigc-reduce");
    // The frontmatter parser reads flat single-line keys only: a folded
    // `description: >` block would reach the skills library as the text ">".
    expect(parsed?.description).toMatch(/^减少学术论文的 AI 味/);
    expect(parsed?.systemPrompt).toContain("python3 .skills/aigc-reduce/scripts/aigc_scan.py");
    expect(parsed?.systemPrompt).not.toContain("~/.claude");
    // The integrity boundary must reach the library entry, ahead of the method.
    expect(parsed?.systemPrompt).toContain("## 诚信边界");
    expect(parsed?.systemPrompt.indexOf("## 诚信边界")).toBeLessThan(parsed!.systemPrompt.indexOf("## 三条铁律"));
  });
});
