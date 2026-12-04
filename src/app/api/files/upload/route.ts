import { NextRequest, NextResponse } from "next/server";
import { uploadFile } from "@/lib/files/filesystem";
import path from "path";
import { randomUUID } from "node:crypto";
import { requirePathAccess } from "@/lib/auth/ownership";
import { jsonError, jsonException } from "@/lib/api-errors";

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();
    const file = formData.get("file") as File | null;
    const targetDir = formData.get("targetDir") as string | null;

    if (!(file instanceof File) || typeof targetDir !== "string" || !targetDir) {
      return jsonError("Missing file or targetDir", 400);
    }

    const access = await requirePathAccess(request, targetDir);
    if (access instanceof NextResponse) {
      return access;
    }

    const asAttachment = formData.get("purpose") === "agent-attachment";
    const name = file.name.split(/[/\\]/).pop() ?? "";
    if (!name || name === "." || name === ".." || /[\u0000-\u001f]/.test(name)) {
      return jsonError("Invalid file name", 400);
    }
    const attachmentPath = asAttachment ? `.attachments/${randomUUID()}/${name}` : undefined;
    const filePath = path.join(targetDir, attachmentPath ?? name);
    if (asAttachment) {
      const pathAccess = await requirePathAccess(request, filePath);
      if (pathAccess instanceof NextResponse) return pathAccess;
    }
    const buffer = Buffer.from(await file.arrayBuffer());

    await uploadFile(filePath, buffer);
    return NextResponse.json({ success: true, path: filePath, attachmentPath });
  } catch (error) {
    return jsonException(error, "Failed to upload file");
  }
}
