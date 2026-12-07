import { and, eq } from "drizzle-orm";
import type { FastifyPluginAsync } from "fastify";
import { isAuthDisabled } from "@/lib/auth/mode";
import { toPublicUser } from "@/lib/auth/session-context";
import { db } from "@/lib/db";
import { users } from "@/lib/db/schema";
import { readJson, requireUser, sendError, sendJson, type ProductRouteOptions } from "./http";

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;
const AVATAR_DATA_URL = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

function validAvatar(value: unknown): value is string {
  if (typeof value !== "string" || value.length > Math.ceil(MAX_AVATAR_BYTES / 3) * 4 + 32) return false;
  const match = AVATAR_DATA_URL.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], "base64");
  if (bytes.length > MAX_AVATAR_BYTES || bytes.toString("base64") !== match[2]) return false;
  switch (match[1]) {
    case "png": return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case "jpeg": return bytes.subarray(0, 3).toString("hex") === "ffd8ff";
    case "webp": return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
    case "gif": return ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6));
    default: return false;
  }
}

export const userProfilePlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.patch("/api/user/profile", async (request, reply) => {
    if (isAuthDisabled()) return sendError(reply, "免登录模式下无法修改个人资料", 403);
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    if (auth.session.id === "access-key") return sendError(reply, "请通过浏览器登录后修改个人资料", 403);

    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return sendError(reply, "请求必须使用 JSON", 415);

    try {
      const input = await readJson<Record<string, unknown>>(request);
      if (!input || typeof input !== "object" || Array.isArray(input)) {
        return sendError(reply, "请求体格式不正确", 400);
      }
      const patch: { name?: string; avatar?: string | null; updatedAt: string } = {
        updatedAt: new Date().toISOString(),
      };
      if ("name" in input) {
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (!name || name.length > 40) return sendError(reply, "昵称需要 1–40 个字符", 400);
        patch.name = name;
      }
      if ("avatar" in input) {
        if (input.avatar !== null && !validAvatar(input.avatar)) {
          return sendError(reply, "头像需为不超过 2 MB 的 PNG、JPG、WebP 或 GIF 图片", 400);
        }
        patch.avatar = input.avatar as string | null;
      }
      if (patch.name === undefined && patch.avatar === undefined) {
        return sendError(reply, "没有需要更新的字段", 400);
      }

      const activeUser = and(eq(users.id, auth.user.id), eq(users.isActive, true));
      await db.update(users).set(patch).where(activeUser);
      const [user] = await db.select().from(users).where(activeUser).limit(1);
      if (!user) return sendError(reply, "用户不存在", 404);
      return sendJson(reply, 200, { user: toPublicUser(user) });
    } catch (error) {
      request.log.error({ err: error }, "Failed to persist personal profile");
      return sendError(reply, "保存个人资料失败", 500);
    }
  });
};
