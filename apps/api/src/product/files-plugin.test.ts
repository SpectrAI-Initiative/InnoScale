import Fastify from "fastify";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { createAgsCsvWriter } from "../broker";
import { filesPlugin } from "./files-plugin";

const access = vi.hoisted(() => ({ root: "", allowed: true }));
vi.mock("@/lib/auth/workspace-access", () => ({
  findOwnedWorkspace: async (_auth: AuthContext, id: string) =>
    id === "mine" ? { folderPath: access.root } : null,
  checkWorkspacePathsAccess: async () => ({ ok: access.allowed }),
}));
vi.mock("@/lib/files/filesystem", () => ({ validatePath: (value: string) => value }));

describe("AGS CSV upload", () => {
  const env = { COS_REGION: "other", COS_BUCKET: "history", COS_SECRET_ID: "fake", COS_SECRET_KEY: "fake" };
  const storage = { cos: { bucketName: "workspace-123", bucketPath: "/sandbox/workspaces/" } };
  const config = {
    region: "ap-shanghai", workspaceStorage: storage, pathMap: [{ from: "/research", to: "/" }],
    toolName: "test", domain: "example.test", instanceTimeout: "1h", workspaceMount: "workspace",
    controlPlane: "daily",
  };
  const app = Fastify();
  app.register(filesPlugin, {
    authenticate: async () => ({ user: { id: "alice" } } as AuthContext),
    uploadWorkspaceCsv: createAgsCsvWriter(config, env),
  });
  const upload = () => app.inject({
    method: "POST", url: "/api/workspaces/mine/files/csv", payload: { name: "数据.csv", content: "gene,value\nY,732.81" },
  });
  const fetchMock = vi.fn<typeof fetch>();
  beforeEach(() => {
    access.root = "/research/users/alice/space";
    access.allowed = true;
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("writes UTF-8 bytes to the exact AGS mount prefix with create-only semantics", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<VersioningConfiguration/>"))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    expect((await upload()).statusCode).toBe(201);
    const host = "https://workspace-123.cos.ap-shanghai.myqcloud.com";
    expect(fetchMock.mock.calls[0][0]).toBe(host + "/?versioning");
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("authorization")).toContain("q-url-param-list=versioning");
    const [url, request] = fetchMock.mock.calls[1];
    expect(url).toBe(host + "/sandbox/workspaces/users/alice/space/" + encodeURIComponent("数据.csv"));
    expect(request?.method).toBe("PUT");
    const headers = new Headers(request?.headers);
    expect(headers.get("x-cos-forbid-overwrite")).toBe("true");
    expect(headers.get("authorization")).toContain("q-header-list=content-type;host;x-cos-forbid-overwrite");
    expect(new TextDecoder().decode(request?.body as Uint8Array)).toBe("gene,value\nY,732.81");
  });

  it("returns 409 on duplicate and never falls back to local disk", async () => {
    fetchMock.mockResolvedValueOnce(new Response("<VersioningConfiguration></VersioningConfiguration>"))
      .mockResolvedValueOnce(new Response(null, { status: 409 }));
    expect((await upload()).statusCode).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["<VersioningConfiguration><Status>Enabled</Status></VersioningConfiguration>", "<Error/>"])(
    "does not PUT if COS cannot enforce exclusive creation (%s)", async (xml) => {
      fetchMock.mockResolvedValueOnce(new Response(xml));
      expect((await upload()).statusCode).toBe(503);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("rejects inaccessible or unmapped workspaces before contacting COS", async () => {
    access.allowed = false;
    expect((await upload()).statusCode).toBe(403);
    access.allowed = true;
    access.root = "/unmapped";
    expect((await upload()).statusCode).toBe(503);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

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
