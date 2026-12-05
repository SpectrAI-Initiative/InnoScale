import { NextRequest, NextResponse } from "next/server";
import { jsonError } from "@/lib/api-errors";
import { requireWorkspaceAccess } from "@/lib/auth/ownership";
import {
  getAgentHistoryStore,
  historyOwnerId,
} from "@/lib/storage/agent-history";
import { agentHistoryError } from "@/lib/storage/agent-history-http";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const { workspaceId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const ownerUserId = historyOwnerId(access.workspace);
    const listed = await getAgentHistoryStore().listSessions(ownerUserId, workspaceId);
    return NextResponse.json(listed);
  } catch (error) {
    return agentHistoryError(error, "Failed to list agent sessions");
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const { workspaceId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const body = await request.json().catch(() => ({}));
    const name = typeof body.name === "string" ? body.name : undefined;
    const ownerUserId = historyOwnerId(access.workspace);
    const created = await getAgentHistoryStore().createSession(ownerUserId, workspaceId, name);
    return NextResponse.json(created, { status: 201 });
  } catch (error) {
    return agentHistoryError(error, "Failed to create agent session");
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const { workspaceId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const body = await request.json().catch(() => ({}));
    const activeSessionId = typeof body.activeSessionId === "string" ? body.activeSessionId.trim() : "";
    if (!activeSessionId) return jsonError("activeSessionId is required", 400);
    const ownerUserId = historyOwnerId(access.workspace);
    const updated = await getAgentHistoryStore().setActiveSession(
      ownerUserId,
      workspaceId,
      activeSessionId,
    );
    return NextResponse.json(updated);
  } catch (error) {
    return agentHistoryError(error, "Failed to update active agent session");
  }
}
