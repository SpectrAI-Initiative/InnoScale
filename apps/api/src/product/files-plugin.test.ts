import Fastify from "fastify";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { filesPlugin } from "./files-plugin";

const access = vi.hoisted(() => ({ root: "", allowed: true }));
vi.mock("@/lib/auth/workspace-access", () => ({
  findOwnedWorkspace: async (_auth: AuthContext, id: string) =>
    id === "mine" ? { folderPath: access.root } : null,
  checkWorkspacePathsAccess: async () => ({ ok: access.allowed }),
}));
vi.mock("@/lib/files/filesystem", () => ({ validatePath: (value: string) => value }));

describe("workspace CSV upload", () => {
  const app = Fastify();
  app.register(filesPlugin, { authenticate: async () => ({ user: { id: "alice" } } as AuthContext) });
  const upload = (name: string, content = "gene,value\nGENE_X,42.5", workspace = "mine") =>
    app.inject({ method: "POST", url: `/api/workspaces/${workspace}/files/csv`, payload: { name, content } });

  beforeEach(async () => {
    access.root = await mkdtemp(path.join(tmpdir(), "innoscale-csv-"));
    access.allowed = true;
  });
  afterEach(async () => {
    await rm(access.root, { recursive: true, force: true });
  });

  it("saves the file in the owned workspace and never overwrites it", async () => {
    expect((await upload("测量.csv")).statusCode).toBe(201);
    expect((await upload("测量.csv", "different")).statusCode).toBe(409);
    expect(await readFile(path.join(access.root, "测量.csv"), "utf8")).toBe("gene,value\nGENE_X,42.5");
  });

  it("checks workspace and path permissions independently", async () => {
    expect((await upload("x.csv", "x", "other")).statusCode).toBe(403);
    access.allowed = false;
    expect((await upload("x.csv")).statusCode).toBe(403);
  });

  it("rejects path components, non-CSV files, binary content and oversized UTF-8", async () => {
    for (const name of ["../x.csv", "x\\y.csv", "x.csv.sh", "/x.csv"]) {
      expect((await upload(name)).statusCode).toBe(400);
    }
    expect((await upload("x.csv", "\0")).statusCode).toBe(400);
    expect((await upload("x.csv", "值".repeat(90_000))).statusCode).toBe(413);
  });
});
