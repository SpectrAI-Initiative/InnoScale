import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readdir: vi.fn(),
  readFile: vi.fn(),
  rows: vi.fn(),
  update: vi.fn(),
}));
vi.mock("fs", () => ({ promises: { readdir: mocks.readdir, readFile: mocks.readFile } }));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: mocks.rows }) }),
    update: mocks.update,
  },
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.readdir.mockResolvedValue([{ name: "research", isDirectory: () => true }]);
  mocks.readFile.mockResolvedValue("Research instructions");
  mocks.rows.mockResolvedValue([{
    id: "builtin", slug: "research", name: "research", systemPrompt: "Research instructions",
    description: null, steps: null, allowedTools: null, parameters: null,
  }]);
});

it("shares initial sync and skips writes for unchanged skills on later list requests", async () => {
  const { ensureProjectDefaultSkills } = await import("./default-skills");
  await Promise.all([ensureProjectDefaultSkills(), ensureProjectDefaultSkills()]);
  await ensureProjectDefaultSkills();
  expect(mocks.readdir).toHaveBeenCalledTimes(1);
  expect(mocks.rows).toHaveBeenCalledTimes(1);
  expect(mocks.update).not.toHaveBeenCalled();
});

it("retries initialization after a temporary database failure", async () => {
  mocks.rows.mockRejectedValueOnce(new Error("temporary"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { ensureProjectDefaultSkills } = await import("./default-skills");
    await ensureProjectDefaultSkills();
    await ensureProjectDefaultSkills();
    expect(mocks.rows).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
  }
});
