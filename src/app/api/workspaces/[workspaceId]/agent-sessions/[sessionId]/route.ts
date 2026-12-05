import { NextRequest, NextResponse } from "next/server";
import type { UIMessage } from "ai";
import { usageMeter } from "@/lib/runtime/billing-contract/default";
import { withReplyUsage } from "@/lib/billing/reply-usage-types";
import { jsonError } from "@/lib/api-errors";
import { requireWorkspaceAccess } from "@/lib/auth/ownership";
import {
  getAgentHistoryStore,
  historyOwnerId,
} from "@/lib/storage/agent-history";
import { agentHistoryError } from "@/lib/storage/agent-history-http";

type RouteParams = { params: Promise<{ workspaceId: string; sessionId: string }> };

export async function GET(request: NextRequest, { params }: RouteParams) {
  try {
    const { workspaceId, sessionId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const ownerUserId = historyOwnerId(access.workspace);
    const record = await getAgentHistoryStore().getSession(ownerUserId, workspaceId, sessionId);
    const messages = await usageMeter.loadAgentReplyUsage(access.auth.user.id, workspaceId, sessionId, record.messages);
    return NextResponse.json({ ...record, messages });
  } catch (error) {
    return agentHistoryError(error, "Failed to load agent session");
  }
}

export async function PUT(request: NextRequest, { params }: RouteParams) {
  try {
    const { workspaceId, sessionId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const body = await request.json().catch(() => ({}));
    if (!Array.isArray(body.messages)) return jsonError("messages is required", 400);
    const ownerUserId = historyOwnerId(access.workspace);
    const saved = await getAgentHistoryStore().putSessionMessages(
      ownerUserId,
      workspaceId,
      sessionId,
      (body.messages as UIMessage[]).map(message => message && withReplyUsage(message)),
      {
        etag: typeof body.etag === "string" ? body.etag : null,
        replace: body.replace === true,
      },
    );
    return NextResponse.json(saved);
  } catch (error) {
    return agentHistoryError(error, "Failed to save agent session");
  }
}

export async function PATCH(request: NextRequest, { params }: RouteParams) {
  try {
    const { workspaceId, sessionId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const body = await request.json().catch(() => ({}));
    const name = typeof body.name === "string" ? body.name : "";
    const ownerUserId = historyOwnerId(access.workspace);
    const updated = await getAgentHistoryStore().renameSession(
      ownerUserId,
      workspaceId,
      sessionId,
      name,
    );
    return NextResponse.json(updated);
  } catch (error) {
    return agentHistoryError(error, "Failed to rename agent session");
  }
}

export async function DELETE(request: NextRequest, { params }: RouteParams) {
  try {
    const { workspaceId, sessionId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const ownerUserId = historyOwnerId(access.workspace);
    const updated = await getAgentHistoryStore().deleteSession(ownerUserId, workspaceId, sessionId);
    return NextResponse.json(updated);
  } catch (error) {
    return agentHistoryError(error, "Failed to delete agent session");
  }
}
