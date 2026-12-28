import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.join(process.cwd(), "drizzle");
const journal = JSON.parse(readFileSync(path.join(root, "meta", "_journal.json"), "utf8")) as {
  entries: Array<{ idx: number; when: number; tag: string }>;
};

describe("drizzle migration journal", () => {
  // The MySQL migrator applies only entries newer than the newest timestamp the
  // database has recorded. An entry stamped older than one before it is skipped
  // for good by every database already past that point (0008 once was: prod and
  // pre never got the sandbox tables, and 0010 then failed on start).
  it("stamps every migration later than the one before it", () => {
    for (let i = 1; i < journal.entries.length; i += 1) {
      const prev = journal.entries[i - 1];
      const entry = journal.entries[i];
      expect(entry.when, `${entry.tag} must be stamped after ${prev.tag}`).toBeGreaterThan(prev.when);
    }
  });

  it("lists each migration once, in order, with its SQL file", () => {
    expect(journal.entries.map((entry) => entry.idx)).toEqual(journal.entries.map((_, index) => index));
    for (const entry of journal.entries) {
      expect(existsSync(path.join(root, `${entry.tag}.sql`)), entry.tag).toBe(true);
    }
  });
});
