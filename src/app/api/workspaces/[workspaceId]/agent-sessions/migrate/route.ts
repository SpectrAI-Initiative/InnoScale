import { NextRequest, NextResponse } from "next/server";
import type { UIMessage } from "ai";
import { jsonError } from "@/lib/api-errors";
import { requireWorkspaceAccess } from "@/lib/auth/ownership";
import {
  getAgentHistoryStore,
  historyOwnerId,
} from "@/lib/storage/agent-history";
import { agentHistoryError } from "@/lib/storage/agent-history-http";

type IncomingSession = {
  id?: unknown;
  name?: unknown;
  createdAt?: unknown;
  messages?: unknown;
};

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ workspaceId: string }> },
) {
  try {
    const { workspaceId } = await params;
    const access = await requireWorkspaceAccess(request, workspaceId, { personal: true });
    if (access instanceof NextResponse) return access;
    const body = await request.json().catch(() => ({}));
    if (!Array.isArray(body.sessions)) {
      return jsonError("sessions is required", 400);
    }
    const sessions = (body.sessions as IncomingSession[]).flatMap((session) => {
      if (typeof session.id !== "string" || typeof session.name !== "string") return [];
      return [{
        id: session.id,
        name: session.name,
        createdAt: typeof session.createdAt === "string" ? session.createdAt : undefined,
        messages: Array.isArray(session.messages) ? session.messages as UIMessage[] : [],
      }];
    });
    const ownerUserId = historyOwnerId(access.workspace);
    const result = await getAgentHistoryStore().migrateIfEmpty(ownerUserId, workspaceId, {
      sessions,
      activeSessionId: typeof body.activeSessionId === "string" ? body.activeSessionId : undefined,
    });
    return NextResponse.json(result);
  } catch (error) {
    return agentHistoryError(error, "Failed to migrate agent sessions");
  }
}
