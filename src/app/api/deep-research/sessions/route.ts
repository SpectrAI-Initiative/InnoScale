import { billingGate } from "@/lib/runtime/billing-contract/default";
import { NextRequest, NextResponse } from "next/server";
import { listSessions, createSession, addMessage, getSession } from "@/lib/deep-research/event-store";
import { ensureInterfaceShell } from "@/lib/deep-research/interface-shell";
import { ACTIVE_MODEL_ROLES } from "@/lib/deep-research/role-registry";
import type { ModelRole } from "@/lib/deep-research/types";
import {
  handleDeepResearchRouteError,
  isRecord,
  parseOptionalString,
  parseRequiredString,
  parseOptionalStringArray,
} from "@/lib/deep-research/api-helpers";
import { requireWorkspaceAccess } from "@/lib/auth/ownership";

export async function GET(req: NextRequest) {
  try {
    const workspaceId = parseRequiredString(
      req.nextUrl.searchParams.get("workspaceId"),
      "Missing workspaceId",
    );
    const access = await requireWorkspaceAccess(req, workspaceId);
    if (access instanceof NextResponse) {
      return access;
    }
    const sessions = await listSessions(workspaceId);
    return NextResponse.json(sessions);
  } catch (error) {
    return handleDeepResearchRouteError(error, "Failed to fetch sessions");
  }
}

async function billingPostHandler(req: NextRequest) {
  try {
    const body = await req.json();
    const workspaceId = parseRequiredString(body.workspaceId, "Missing workspaceId");
    const access = await requireWorkspaceAccess(req, workspaceId);
    if (access instanceof NextResponse) {
      return access;
    }
    const title = parseRequiredString(body.title, "Missing title");
    const content = parseOptionalString(body.content, "Invalid content");
    const files = parseOptionalStringArray(body.files, "Invalid files");
    const config = isRecord(body.config) ? { ...body.config } : undefined;
    if (config?.leadRole !== undefined) {
      if (!ACTIVE_MODEL_ROLES.includes(config.leadRole as (typeof ACTIVE_MODEL_ROLES)[number])) {
        return NextResponse.json({ error: "Invalid leadRole" }, { status: 400 });
      }
      config.leadRole = config.leadRole as ModelRole;
    }

    const session = await createSession(workspaceId, title, config);

    // If content is provided (from text intake or uploaded file contents),
    // create the initial user message automatically.
    if (content && typeof content === "string" && content.trim()) {
      const metadata: Record<string, unknown> = {};
      if (Array.isArray(files) && files.length > 0) {
        metadata.sourceFiles = files;
        metadata.intakeMode = "upload";
      } else {
        metadata.intakeMode = "text";
      }
      await addMessage(session.id, "user", content.trim(), metadata);
    }

    if (session.config.interfaceOnly === true) {
      await ensureInterfaceShell(session);
    }
    const updatedSession = await getSession(session.id);

    return NextResponse.json(updatedSession ?? session, { status: 201 });
  } catch (error) {
    return handleDeepResearchRouteError(error, "Failed to create session");
  }
}

export async function POST(...args: Parameters<typeof billingPostHandler>) {
  return billingGate.guardRequest(args[0], () => billingPostHandler(...args));
}
