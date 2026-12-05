import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { jsonError, jsonException } from "@/lib/api-errors";
import { requireDeepResearchSessionAccess, requireWorkspaceAccess } from "@/lib/auth/ownership";
import { isEmptyAssistantMessage } from "@/lib/agent/sanitize-agent-messages";
import { db } from "@/lib/db";
import { deepResearchMessages, replyFeedback } from "@/lib/db/schema";
import { NODE_DETAIL_ONLY_DISPLAY } from "@/lib/deep-research/node-transcript";
import { REPLY_FEEDBACK_REASONS, type FeedbackReason, type FeedbackTarget } from "@/lib/reply-feedback";
import { getAgentHistoryStore, HISTORY_ID_RE, historyOwnerId } from "@/lib/storage/agent-history";
import { agentHistoryError } from "@/lib/storage/agent-history-http";

function readScope(params: URLSearchParams): Omit<FeedbackTarget, "replyId"> | null {
  const source = params.get("source");
  const workspaceId = params.get("workspaceId");
  const sessionId = params.get("sessionId");
  if ((source !== "agent" && source !== "research") || !workspaceId || !sessionId
      || !HISTORY_ID_RE.test(workspaceId) || !HISTORY_ID_RE.test(sessionId)) return null;
  return { source, workspaceId, sessionId };
}

async function authorize(request: NextRequest, scope: Omit<FeedbackTarget, "replyId">, replyId?: string) {
  if (scope.source === "research") {
    const access = await requireDeepResearchSessionAccess(request, scope.sessionId);
    if (access instanceof NextResponse) return access;
    if (access.session.workspaceId !== scope.workspaceId) return jsonError("Research session access denied", 403);
    if (replyId) {
      const [entry] = await db.select({ metadata: deepResearchMessages.metadataJson }).from(deepResearchMessages).where(and(
        eq(deepResearchMessages.sessionId, scope.sessionId),
        eq(deepResearchMessages.id, replyId),
        eq(deepResearchMessages.role, "main_brain"),
      )).limit(1);
      if (!entry || (entry.metadata && JSON.parse(entry.metadata)?.display === NODE_DETAIL_ONLY_DISPLAY)) {
        return jsonError("Reply not found", 404);
      }
    }
    return access.auth.user.id;
  }

  const access = await requireWorkspaceAccess(request, scope.workspaceId, { personal: true });
  if (access instanceof NextResponse) return access;
  if (replyId) {
    const owner = historyOwnerId(access.workspace);
    const { messages } = await getAgentHistoryStore().getSession(owner, scope.workspaceId, scope.sessionId);
    if (!messages.some(message => message.id === replyId && message.role === "assistant" && !isEmptyAssistantMessage(message))) {
      return jsonError("Reply not found", 404);
    }
  }
  return access.auth.user.id;
}

export async function GET(request: NextRequest) {
  const scope = readScope(request.nextUrl.searchParams);
  if (!scope) return jsonError("Invalid reply scope", 400);
  try {
    const userId = await authorize(request, scope);
    if (userId instanceof NextResponse) return userId;
    const entries = await db.select({ replyId: replyFeedback.replyId, vote: replyFeedback.vote, reason: replyFeedback.reason })
      .from(replyFeedback).where(and(
        eq(replyFeedback.userId, userId), eq(replyFeedback.source, scope.source),
        eq(replyFeedback.workspaceId, scope.workspaceId), eq(replyFeedback.sessionId, scope.sessionId),
      ));
    return NextResponse.json({ feedback: Object.fromEntries(entries.map(({ replyId, ...entry }) => [replyId, entry])) },
      { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonException(error, "Unable to load feedback");
  }
}

export async function PUT(request: NextRequest) {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return jsonError("JSON is required", 415);
  }
  const scope = readScope(request.nextUrl.searchParams);
  const body = await request.json().catch(() => null);
  const replyId = body?.replyId;
  const vote = body?.vote;
  const reason = body?.reason ?? null;
  if (!scope || typeof replyId !== "string" || !HISTORY_ID_RE.test(replyId)
    || (vote !== "up" && vote !== "down" && vote !== null)
    || (reason !== null && (vote !== "down" || typeof reason !== "string" || !Object.hasOwn(REPLY_FEEDBACK_REASONS, reason)))) {
    return jsonError("Invalid reply feedback", 400);
  }

  try {
    const userId = await authorize(request, scope, replyId);
    if (userId instanceof NextResponse) return userId;
    const id = createHash("sha256").update(JSON.stringify([userId, scope.source, scope.workspaceId, scope.sessionId, replyId])).digest("hex");
    if (vote === null) {
      await db.delete(replyFeedback).where(eq(replyFeedback.id, id));
      return NextResponse.json({ feedback: null });
    }
    const now = new Date().toISOString();
    const entry = { vote, reason: reason as FeedbackReason | null };
    await db.insert(replyFeedback).values({ id, ...scope, userId, replyId, ...entry, createdAt: now, updatedAt: now })
      .onDuplicateKeyUpdate({ set: { ...entry, updatedAt: now } });
    return NextResponse.json({ feedback: entry });
  } catch (error) {
    return scope.source === "agent" ? agentHistoryError(error, "Unable to save feedback") : jsonException(error, "Unable to save feedback");
  }
}
