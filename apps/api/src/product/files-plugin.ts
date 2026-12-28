import path from "node:path";
import { promises as fs } from "node:fs";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { checkWorkspacePathsAccess } from "@/lib/auth/workspace-access";
import { resolveProvisioningPath } from "@/lib/auth/workspace-roots";
import {
  createDirectory,
  listDirectory,
  readFile,
  readFileBuffer,
  validatePath,
  writeFile,
} from "@/lib/files/filesystem";
import { CosPreconditionError } from "@/lib/storage/cos-client";
import { pptxToPdf } from "./pptx-preview";
import type { AuthContext } from "@/types/auth";
import {
  exceptionStatus,
  objectBody,
  requireUser,
  requireWorkspace,
  sendError,
  type ProductRouteOptions,
} from "./http";

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  stl: "model/stl",
  obj: "text/plain",
  ply: "application/x-ply",
  vtk: "application/x-vtk",
  vtp: "application/x-vtk",
  gltf: "model/gltf+json",
  glb: "model/gltf-binary",
  fbx: "application/octet-stream",
  dae: "model/vnd.collada+xml",
  "3ds": "application/x-3ds",
  "3mf": "application/vnd.ms-package.3dmanufacturing-3dmodel+xml",
  pcd: "application/octet-stream",
};

function queryPath(request: FastifyRequest): string | null {
  const raw = (request.query as { path?: unknown }).path;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : null;
}

async function provisioningPath(auth: AuthContext, target: string): Promise<string | null> {
  try {
    return resolveProvisioningPath(auth, target);
  } catch {
    return null;
  }
}

/**
 * File browse/read/raw/write/mkdir.
 * Browse and mkdir use provisioning roots; read, raw, and write require the
 * path to sit inside a workspace the caller already owns.
 */
export const filesPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  // Store small UTF-8 CSVs on the persistent workspace mount. The browser
  // supplies a basename only. Never follow or replace an existing file.
  app.post<{ Params: { workspaceId: string } }>(
    "/api/workspaces/:workspaceId/files/csv",
    async (request, reply) => {
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, request.params.workspaceId, reply);
      if (!workspace) return;
      const { name, content } = objectBody(request);
      if (typeof name !== "string" || !/^[\p{L}\p{N}_ -][\p{L}\p{N}_. -]*\.csv$/iu.test(name)
          || Buffer.byteLength(name) > 255 || typeof content !== "string" || content.includes("\0")) {
        return sendError(reply, 400, "Invalid CSV");
      }
      if (Buffer.byteLength(content) > 256 * 1024) return sendError(reply, 413, "CSV too large");
      try {
        const target = validatePath(path.join(workspace.folderPath, name));
        const check = await checkWorkspacePathsAccess(auth, [target]);
        if (!check.ok) return sendError(reply, 403, "Path access denied");
        if (options.uploadWorkspaceCsv) {
          try {
            await options.uploadWorkspaceCsv(workspace.folderPath, name, content);
          } catch (error) {
            if (error instanceof CosPreconditionError) return sendError(reply, 409, "File already exists");
            return sendError(reply, 503, "Workspace upload unavailable");
          }
        } else {
          await fs.writeFile(target, content, { flag: "wx" });
        }
        return reply.code(201).send({ name });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return sendError(reply, 409, "File already exists");
        const failure = exceptionStatus(error, "Failed to upload CSV");
        return sendError(reply, failure.status, failure.error);
      }
    },
  );

  app.get("/api/files/browse", async (request, reply) => {
    try {
      const dirPath = queryPath(request);
      if (!dirPath) return sendError(reply, 400, "Missing path parameter");

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const canonical = await provisioningPath(auth, dirPath);
      if (!canonical) return sendError(reply, 403, "Path access denied");

      const entries = await listDirectory(canonical);
      return reply.send(entries);
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to browse directory");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.get("/api/files/read", async (request, reply) => {
    try {
      const filePath = queryPath(request);
      if (!filePath) return sendError(reply, 400, "Missing path parameter");

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const check = await checkWorkspacePathsAccess(auth, [filePath]);
      if (!check.ok) return sendError(reply, 403, "Path access denied");

      const content = await readFile(filePath);
      return reply.send({ content });
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to read file");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.get("/api/files/raw", async (request, reply) => {
    try {
      const filePath = queryPath(request);
      if (!filePath) return sendError(reply, 400, "Missing path parameter");

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const check = await checkWorkspacePathsAccess(auth, [filePath]);
      if (!check.ok) return sendError(reply, 403, "Path access denied");

      const buffer = await readFileBuffer(filePath);
      const ext = path.extname(filePath).slice(1).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      // download=1 forces a save-as download with a safe, quoted filename.
      // Otherwise the file is served inline for in-app preview.
      const wantsDownload = (request.query as { download?: string } | undefined)?.download === "1";
      const disposition = wantsDownload
        ? `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(filePath))}`
        : "inline";
      return reply
        .code(200)
        .header("Content-Type", contentType)
        .header("Content-Disposition", disposition)
        .header("Content-Length", buffer.length.toString())
        .send(buffer);
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to read file");
      return sendError(reply, failure.status, failure.error);
    }
  });

  // Convert an agent-generated .pptx to PDF for the browser preview panel.
  // The converted PDF is cached server-side (keyed by source path + mtime), so
  // only the first open pays the LibreOffice conversion cost.
  app.get("/api/files/pdf-preview", async (request, reply) => {
    try {
      const filePath = queryPath(request);
      if (!filePath) return sendError(reply, 400, "Missing path parameter");
      if (!filePath.toLowerCase().endsWith(".pptx")) {
        return sendError(reply, 400, "Only .pptx files can be converted");
      }

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const check = await checkWorkspacePathsAccess(auth, [filePath]);
      if (!check.ok) return sendError(reply, 403, "Path access denied");

      // Convert to a server-side cached PDF, then read it directly. The cache
      // lives in /tmp (outside workspace roots), so bypass the workspace
      // validator here — the path came from pptxToPdf, not from the client.
      const pdfPath = await pptxToPdf(filePath);
      const buffer = await fs.readFile(pdfPath);
      return reply
        .code(200)
        .header("Content-Type", "application/pdf")
        .header("Content-Disposition", "inline")
        .header("Cache-Control", "private, max-age=3600")
        .header("Content-Length", buffer.length.toString())
        .send(buffer);
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to convert presentation to PDF");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.post("/api/files/write", async (request, reply) => {
    try {
      const body = objectBody(request);
      const filePath = body.path;
      const content = body.content;
      if (typeof filePath !== "string" || !filePath || content === undefined) {
        return sendError(reply, 400, "Missing path or content");
      }

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const check = await checkWorkspacePathsAccess(auth, [filePath]);
      if (!check.ok) return sendError(reply, 403, "Path access denied");

      await writeFile(filePath, String(content));
      return reply.send({ success: true });
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to write file");
      return sendError(reply, failure.status, failure.error);
    }
  });

  app.post("/api/files/mkdir", async (request, reply) => {
    try {
      const body = objectBody(request);
      const dirPath = body.path;
      if (typeof dirPath !== "string" || !dirPath) {
        return sendError(reply, 400, "Missing path");
      }

      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const canonical = await provisioningPath(auth, dirPath);
      if (!canonical) return sendError(reply, 403, "Path access denied");

      await createDirectory(canonical);
      return reply.send({ success: true });
    } catch (error) {
      const failure = exceptionStatus(error, "Failed to create directory");
      return sendError(reply, failure.status, failure.error);
    }
  });
};
