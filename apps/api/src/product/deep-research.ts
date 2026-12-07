import path from "node:path";
import { eq } from "drizzle-orm";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { getConfiguredModelSelection } from "@/lib/ai/provider";
import { isAuthDisabled } from "@/lib/auth/mode";
import { db } from "@/lib/db";
import { workspaces } from "@/lib/db/schema";
import { writeFile } from "@/lib/files/filesystem";
import {
  addMessage,
  appendEvent,
  createArtifact,
  createSession,
  deleteSession,
  getArtifact,
  getArtifacts,
  getEvents,
  getMessages,
  getNode,
  getNodes,
  getSession,
  listSessions,
  updateNode,
  updateSession,
} from "@/lib/deep-research/event-store";
import { ensureInterfaceShell, isInterfaceOnlySession } from "@/lib/deep-research/interface-shell";
import { runManager } from "@/lib/deep-research/run-manager";
import {
  buildHandoffMessage,
  buildHandoffPacket,
  buildResearchTaskBoard,
  buildTaskBoardMessage,
} from "@/lib/deep-research/collaboration-shell";
import {
  ACTIVE_MODEL_ROLES,
  buildStructuredRoleReply,
  getStructuredRoleDefinition,
  RESEARCHER_ROLE_ID,
} from "@/lib/deep-research/role-registry";
import { buildNodeTranscriptMetadata } from "@/lib/deep-research/node-transcript";
import {
  buildDeepResearchConfigForResolvedModel,
  hasDeepResearchModelConfigDrift,
} from "@/lib/deep-research/model-overrides";
import {
  extractFinalReportTextWithFallbackReferences,
  getLatestFinalReportArtifact,
} from "@/lib/deep-research/final-report";
import { compileLaTeXPaperToPdf } from "@/lib/deep-research/latex-compiler";
import {
  buildLaTeXPaper,
  listAvailableTemplates,
  type ConferenceName,
} from "@/lib/deep-research/latex-paper-server";
import {
  badRequest,
  deepResearchErrorPayload,
  isRecord,
  parseNullableString,
  parseOptionalRecord,
  parseOptionalString,
  parseOptionalStringArray,
  parseRequiredString,
  prepareAccessibleSession,
  requireSession,
} from "@/lib/deep-research/route-core";
import type { ArtifactType, CheckpointPackage, ConfirmationOutcome, ModelRole } from "@/lib/deep-research/types";
import { billingGate } from "@/lib/runtime/billing-contract/default";
import { requireDeepResearchRow } from "./access";
import { withProductBilling } from "./billing";
import { readJson, requireUser, requireWorkspace, sendError, sendJson, type ProductRouteOptions } from "./http";

const DEMO_TITLE = "MARS: Multi-scale...";

const VALID_OUTCOMES: ConfirmationOutcome[] = [
  "confirmed",
  "revision_requested",
  "branch_requested",
  "rejected",
  "stopped",
];

const EVENT_BY_OUTCOME: Record<ConfirmationOutcome, "user_confirmed" | "user_requested_revision" | "user_requested_branch" | "user_rejected_result" | "user_requested_stop"> = {
  confirmed: "user_confirmed",
  revision_requested: "user_requested_revision",
  branch_requested: "user_requested_branch",
  rejected: "user_rejected_result",
  stopped: "user_requested_stop",
};

function sendDr(reply: FastifyReply, error: unknown, fallback: string) {
  const payload = deepResearchErrorPayload(error, fallback);
  return sendJson(reply, payload.status, payload.body);
}

function queryString(query: unknown, name: string): string | null {
  if (!query || typeof query !== "object") return null;
  const value = (query as Record<string, unknown>)[name];
  return typeof value === "string" ? value : null;
}

function safeTitle(title: string, max: number): string {
  return title.replace(/[^a-zA-Z0-9\u4e00-\u9fff\s-_]/g, "").replace(/\s+/g, "_").slice(0, max);
}

async function authorizeSession(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ProductRouteOptions,
  sessionId: string,
) {
  const auth = await requireUser(options, request, reply);
  if (!auth) return null;
  const session = await requireDeepResearchRow(auth, sessionId, reply);
  if (!session) return null;
  return { auth, session };
}

type NodeMessageRequest = {
  content: string;
  relatedNodeId?: string;
  metadata?: Record<string, unknown>;
  relatedArtifactIds?: string[];
};

function parseNodeMessageRequest(body: unknown): NodeMessageRequest {
  if (!isRecord(body)) badRequest("Missing or invalid content");
  return {
    content: parseRequiredString(body.content, "Missing or invalid content"),
    relatedNodeId: parseOptionalString(body.relatedNodeId, "Invalid relatedNodeId"),
    metadata: parseOptionalRecord(body.metadata, "Invalid metadata"),
    relatedArtifactIds: parseOptionalStringArray(body.relatedArtifactIds, "Invalid relatedArtifactIds"),
  };
}

function inferRoleId(node: Awaited<ReturnType<typeof getNode>>): ModelRole {
  if (!node) return RESEARCHER_ROLE_ID;
  return typeof node.input?.roleId === "string" ? node.input.roleId as ModelRole : node.assignedRole;
}

async function createStructuredArtifacts(
  sessionId: string,
  node: Awaited<ReturnType<typeof getNode>>,
  content: string,
): Promise<string[]> {
  if (!node) {
    const board = buildResearchTaskBoard(content);
    const artifact = await createArtifact(
      sessionId,
      null,
      "task_graph",
      "Research Coordination Task Board",
      board as unknown as Record<string, unknown>,
    );
    return [artifact.id];
  }
  const roleId = inferRoleId(node);
  const role = getStructuredRoleDefinition(roleId);
  const handoff = buildHandoffPacket(roleId, content);
  if (!role || !handoff) return [];
  const artifact = await createArtifact(sessionId, node.id, "structured_summary", `${role.roleName} Collaboration Packet`, {
    roleId: role.roleId,
    roleName: role.roleName,
    workflowSegment: role.workflowSegment,
    packet: handoff,
    roleResponseContract: role.prompts,
    roleSkills: role.skills,
  });
  return [artifact.id];
}

type UserReplyAutoAction =
  | { mode: "none" }
  | { mode: "resume_after_reply" }
  | { mode: "resume_after_feedback"; nodeId: string; outcome: ConfirmationOutcome };

async function resolveUserReplyAutoAction(
  session: Awaited<ReturnType<typeof requireSession>>,
  content: string,
): Promise<UserReplyAutoAction> {
  if (session.status !== "awaiting_user_confirmation" || !session.pendingCheckpointId) return { mode: "none" };
  const checkpointArtifact = await getArtifact(session.pendingCheckpointId);
  if (!checkpointArtifact || checkpointArtifact.artifactType !== "checkpoint") return { mode: "none" };
  const checkpoint = checkpointArtifact.content as Partial<CheckpointPackage>;
  if (checkpoint.interactionMode === "answer_required") return { mode: "resume_after_reply" };
  if (
    checkpoint.interactionMode === "confirmation" &&
    looksLikeActionableConfirmationFeedback(content) &&
    typeof checkpoint.nodeId === "string" &&
    checkpoint.nodeId.trim().length > 0
  ) {
    return { mode: "resume_after_feedback", nodeId: checkpoint.nodeId, outcome: "revision_requested" };
  }
  return { mode: "none" };
}

function looksLikeActionableConfirmationFeedback(content: string): boolean {
  const normalized = content.trim();
  if (normalized.length < 8) return false;
  if (/(do not continue|don't continue|不要继续|先别继续|暂不继续|不要开始)/i.test(normalized)) return false;
  return [
    /清理|重试|开始|执行|补做|撰写|修复|验证|核实|去重|清除|取消/,
    /\bretry\b|\bclean(?:\s+up)?\b|\bcancel\b|\bstart\b|\bwrite\b|\bverify\b|\bdedupe\b|\bremove\b|\bresume\b|\bproceed\b/i,
  ].some((pattern) => pattern.test(normalized));
}

function isLegacyInterfaceShellSession(session: Awaited<ReturnType<typeof requireSession>>): boolean {
  return session.config.interfaceOnly === true
    && session.config.resolvedModel?.provider === "reserved"
    && session.config.resolvedModel?.modelId === "interface-shell";
}

function parseModelOverridesRecord(
  value: Record<string, unknown>,
): Record<string, { provider: string; modelId: string }> | undefined {
  const parsedEntries = Object.entries(value).flatMap(([roleId, rawOverride]) => {
    if (!isRecord(rawOverride)) return [];
    const provider = parseOptionalString(rawOverride.provider, `Invalid provider for ${roleId}`);
    const modelId = parseOptionalString(rawOverride.modelId, `Invalid modelId for ${roleId}`);
    if (!provider || !modelId) return [];
    return [[roleId, { provider, modelId }] as const];
  });
  return parsedEntries.length > 0 ? Object.fromEntries(parsedEntries) : undefined;
}

async function reportBundle(sessionId: string): Promise<
  | { ok: false; error: string }
  | { ok: true; session: NonNullable<Awaited<ReturnType<typeof getSession>>>; artifacts: Awaited<ReturnType<typeof getArtifacts>>; reportText: string }
> {
  const session = await getSession(sessionId);
  if (!session) return { ok: false, error: "Session not found" };
  const artifacts = await getArtifacts(sessionId);
  const finalReport = getLatestFinalReportArtifact(artifacts);
  if (!finalReport) return { ok: false, error: "No final report found" };
  const reportText = extractFinalReportTextWithFallbackReferences(finalReport, artifacts);
  return { ok: true, session, artifacts, reportText };
}

export const deepResearchPlugin: FastifyPluginAsync<ProductRouteOptions> = async (app, options) => {
  app.get("/api/deep-research/sessions", async (request, reply) => {
    try {
      const workspaceId = parseRequiredString(queryString(request.query, "workspaceId"), "Missing workspaceId");
      const auth = await requireUser(options, request, reply);
      if (!auth) return;
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;
      return sendJson(reply, 200, await listSessions(workspaceId));
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch sessions");
    }
  });

  app.post("/api/deep-research/sessions", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    try {
      return await withProductBilling(auth.user.id, async () => {
        const body = await readJson<Record<string, unknown>>(request);
        const workspaceId = parseRequiredString(body.workspaceId, "Missing workspaceId");
        const workspace = await requireWorkspace(auth, workspaceId, reply);
        if (!workspace) return;
        const title = parseRequiredString(body.title, "Missing title");
        const content = parseOptionalString(body.content, "Invalid content");
        const files = parseOptionalStringArray(body.files, "Invalid files");
        const config = isRecord(body.config) ? { ...body.config } : undefined;
        if (config?.leadRole !== undefined) {
          if (!ACTIVE_MODEL_ROLES.includes(config.leadRole as (typeof ACTIVE_MODEL_ROLES)[number])) {
            return sendError(reply, "Invalid leadRole", 400);
          }
          config.leadRole = config.leadRole as ModelRole;
        }
        const session = await createSession(workspaceId, title, config);
        if (content && content.trim()) {
          const metadata: Record<string, unknown> = {};
          if (Array.isArray(files) && files.length > 0) {
            metadata.sourceFiles = files;
            metadata.intakeMode = "upload";
          } else {
            metadata.intakeMode = "text";
          }
          await addMessage(session.id, "user", content.trim(), metadata);
        }
        if (session.config.interfaceOnly === true) await ensureInterfaceShell(session);
        const updatedSession = await getSession(session.id);
        return sendJson(reply, 201, updatedSession ?? session);
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to create session");
    }
  });

  app.post("/api/deep-research/demo-seed", async (request, reply) => {
    const auth = await requireUser(options, request, reply);
    if (!auth) return;
    if (!isAuthDisabled()) {
      return sendJson(reply, 501, {
        error: "Deep Research demo seed is only available when authentication is disabled",
        code: "demo_seed_unavailable",
      });
    }
    try {
      const body = await readJson<{ workspaceId?: unknown }>(request);
      const workspaceId = parseRequiredString(body.workspaceId, "Missing workspaceId");
      const workspace = await requireWorkspace(auth, workspaceId, reply);
      if (!workspace) return;
      const sessions = await listSessions(workspaceId);
      const target = sessions.find((session) => session.title === DEMO_TITLE);
      if (!target) return sendJson(reply, 200, { ok: true, seeded: false, reason: "MARS session not found" });
      await updateSession(target.id, { status: "completed", contextTag: "final_report", error: null });
      const artifacts = await getArtifacts(target.id);
      if (!getLatestFinalReportArtifact(artifacts)) {
        await createArtifact(target.id, null, "final_report", "演示研究报告", {
          report: [
            "# 演示数据",
            "",
            "这是本地验证用的演示研究报告，不是真实研究结果。",
            "",
            target.title,
          ].join("\n"),
          demo: true,
        });
      }
      return sendJson(reply, 200, { ok: true, seeded: true, sessionId: target.id });
    } catch (error) {
      return sendDr(reply, error, "Failed to seed demo session");
    }
  });

  app.get("/api/deep-research/sessions/:id", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      const session = await requireSession(sessionId);
      const configuredModel = await getConfiguredModelSelection();
      const resolvedModel = { provider: configuredModel.providerId, modelId: configuredModel.modelId };
      if (isLegacyInterfaceShellSession(session)) {
        await updateSession(sessionId, {
          config: buildDeepResearchConfigForResolvedModel(session.config, resolvedModel, { interfaceOnly: false }),
        });
        return sendJson(reply, 200, await requireSession(sessionId));
      }
      const nextConfig = buildDeepResearchConfigForResolvedModel(session.config, resolvedModel);
      const needsModelSync = session.config.interfaceOnly !== true && hasDeepResearchModelConfigDrift(session.config, nextConfig);
      if (needsModelSync) {
        await updateSession(sessionId, { config: nextConfig });
        return sendJson(reply, 200, await requireSession(sessionId));
      }
      if (isInterfaceOnlySession(session)) {
        await ensureInterfaceShell(session);
        return sendJson(reply, 200, await requireSession(sessionId));
      }
      return sendJson(reply, 200, session);
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch session");
    }
  });

  app.delete("/api/deep-research/sessions/:id", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      await requireSession(sessionId);
      if (runManager.isRunning(sessionId)) runManager.abortRun(sessionId);
      await deleteSession(sessionId);
      return sendJson(reply, 200, { success: true });
    } catch (error) {
      return sendDr(reply, error, "Failed to delete session");
    }
  });

  app.patch("/api/deep-research/sessions/:id", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    try {
      return await withProductBilling(access.auth.user.id, async () => {
        const session = await requireSession(sessionId);
        const configuredModel = await getConfiguredModelSelection();
        const body = await readJson<Record<string, unknown>>(request);
        const updates: Record<string, unknown> = {};
        let nextConfig = session.config;
        let configChanged = false;
        if (body.remoteProfileId !== undefined) {
          updates.remoteProfileId = parseNullableString(body.remoteProfileId, "Invalid remoteProfileId");
        }
        if (body.title !== undefined) updates.title = parseOptionalString(body.title, "Invalid title");
        if (body.leadRole !== undefined) {
          if (!ACTIVE_MODEL_ROLES.includes(body.leadRole as (typeof ACTIVE_MODEL_ROLES)[number])) {
            return sendError(reply, "Invalid leadRole", 400);
          }
          nextConfig = { ...nextConfig, leadRole: body.leadRole as ModelRole };
          configChanged = true;
        }
        if (body.modelOverrides !== undefined) {
          if (!isRecord(body.modelOverrides)) return sendError(reply, "Invalid modelOverrides", 400);
          nextConfig = { ...nextConfig, modelOverrides: parseModelOverridesRecord(body.modelOverrides) };
          configChanged = true;
        }
        if (configChanged) {
          updates.config = buildDeepResearchConfigForResolvedModel(
            nextConfig,
            nextConfig.resolvedModel ?? { provider: configuredModel.providerId, modelId: configuredModel.modelId },
          );
        }
        if (Object.keys(updates).length === 0) return sendError(reply, "No valid fields to update", 400);
        await updateSession(sessionId, updates as Parameters<typeof updateSession>[1]);
        return sendJson(reply, 200, await requireSession(sessionId));
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to update session");
    }
  });

  app.get("/api/deep-research/sessions/:id/messages", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      await prepareAccessibleSession(sessionId);
      return sendJson(reply, 200, await getMessages(sessionId));
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch messages");
    }
  });

  app.get("/api/deep-research/sessions/:id/nodes", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      await prepareAccessibleSession(sessionId);
      return sendJson(reply, 200, await getNodes(sessionId));
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch nodes");
    }
  });

  app.get("/api/deep-research/sessions/:id/artifacts", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      await prepareAccessibleSession(sessionId);
      const nodeId = queryString(request.query, "nodeId") ?? undefined;
      const type = queryString(request.query, "type") ?? undefined;
      return sendJson(reply, 200, await getArtifacts(sessionId, {
        nodeId,
        type: (type || undefined) as ArtifactType | undefined,
      }));
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch artifacts");
    }
  });

  app.get("/api/deep-research/sessions/:id/artifacts/:artifactId", async (request, reply) => {
    const { id: sessionId, artifactId } = request.params as { id: string; artifactId: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    const artifact = await getArtifact(artifactId);
    if (!artifact || artifact.sessionId !== sessionId) return sendError(reply, "Artifact not found", 404);
    return sendJson(reply, 200, artifact);
  });

  app.get("/api/deep-research/sessions/:id/events", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      await prepareAccessibleSession(sessionId);
      const since = queryString(request.query, "since") ?? undefined;
      return sendJson(reply, 200, await getEvents(sessionId, since));
    } catch (error) {
      return sendDr(reply, error, "Failed to fetch events");
    }
  });

  app.post("/api/deep-research/sessions/:id/export", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      const body = await readJson<{ filename?: string }>(request);
      const bundle = await reportBundle(sessionId);
      if (!bundle.ok) {
        return sendError(reply, bundle.error === "Session not found" ? "Session not found" : "No final report found for this session", 404);
      }
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, bundle.session.workspaceId));
      if (!workspace) return sendError(reply, "Workspace not found", 404);
      const now = new Date();
      const dateStr = now.toISOString().split("T")[0];
      const markdown = [
        `# ${bundle.session.title}`,
        "",
        `> Deep Research Report | Generated: ${now.toLocaleString()} | Session: \`${sessionId}\``,
        "",
        "---",
        "",
        bundle.reportText,
      ].join("\n");
      const filename = body.filename || `${safeTitle(bundle.session.title, 80)}_${dateStr}.md`;
      const filePath = path.join(workspace.folderPath, "deep-research-reports", filename);
      await writeFile(filePath, markdown);
      return sendJson(reply, 200, { success: true, filePath, filename });
    } catch (error) {
      return sendError(reply, error instanceof Error ? error.message : "Failed to export report", 500);
    }
  });

  app.get("/api/deep-research/sessions/:id/export/latex", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      const bundle = await reportBundle(sessionId);
      if (!bundle.ok) {
        return sendError(reply, bundle.error === "Session not found" ? "Session not found" : "No final report found", 404);
      }
      const conference = (queryString(request.query, "conference") as ConferenceName) || undefined;
      const result = buildLaTeXPaper({
        markdownReport: bundle.reportText,
        artifacts: bundle.artifacts,
        conference,
        title: bundle.session.title,
      });
      return sendJson(reply, 200, {
        texContent: result.texContent,
        bibContent: result.bibContent,
        title: result.title,
        abstract: result.abstract,
        conference: result.conference,
        wordCount: result.wordCount,
        bibEntryCount: result.bibEntries.length,
        figureCount: result.figures.length,
        tableCount: result.tables.length,
      });
    } catch (error) {
      return sendError(reply, error instanceof Error ? error.message : "Failed to generate LaTeX", 500);
    }
  });

  app.post("/api/deep-research/sessions/:id/export/latex", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      const body = await readJson<{ conference?: ConferenceName; filename?: string }>(request);
      const bundle = await reportBundle(sessionId);
      if (!bundle.ok) {
        return sendError(reply, bundle.error === "Session not found" ? "Session not found" : "No final report found", 404);
      }
      const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, bundle.session.workspaceId));
      if (!workspace) return sendError(reply, "Workspace not found", 404);
      const result = buildLaTeXPaper({
        markdownReport: bundle.reportText,
        artifacts: bundle.artifacts,
        conference: body.conference || undefined,
        title: bundle.session.title,
      });
      const dateStr = new Date().toISOString().split("T")[0];
      const baseName = body.filename || `${safeTitle(bundle.session.title, 60)}_${dateStr}`;
      const reportsDir = path.join(workspace.folderPath, "deep-research-reports");
      const texFilename = `${baseName}.tex`;
      const bibFilename = `${baseName}.bib`;
      const texPath = path.join(reportsDir, texFilename);
      const bibPath = path.join(reportsDir, bibFilename);
      await writeFile(texPath, result.texContent);
      await writeFile(bibPath, result.bibContent);
      return sendJson(reply, 200, {
        success: true,
        texPath,
        bibPath,
        texFilename,
        bibFilename,
        conference: result.conference,
        wordCount: result.wordCount,
      });
    } catch (error) {
      return sendError(reply, error instanceof Error ? error.message : "Failed to export LaTeX", 500);
    }
  });

  app.put("/api/deep-research/sessions/:id/export/latex", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    return sendJson(reply, 200, { templates: listAvailableTemplates() });
  });

  app.post("/api/deep-research/sessions/:id/export/latex/compile", async (request, reply) => {
    try {
      const { id: sessionId } = request.params as { id: string };
      const access = await authorizeSession(request, reply, options, sessionId);
      if (!access) return reply;
      const bundle = await reportBundle(sessionId);
      if (!bundle.ok) {
        return sendError(reply, bundle.error === "Session not found" ? "Session not found" : "No final report found", 404);
      }
      const conference = (queryString(request.query, "conference") as ConferenceName) || undefined;
      const result = compileLaTeXPaperToPdf({
        markdownReport: bundle.reportText,
        artifacts: bundle.artifacts,
        conference,
        title: bundle.session.title,
      });
      if (result.kind === "pdf") {
        const safeName = safeTitle(bundle.session.title, 60);
        return reply
          .code(200)
          .header("Content-Type", "application/pdf")
          .header("Content-Disposition", `attachment; filename="${safeName}.pdf"`)
          .header("Content-Length", String(result.pdfBuffer.length))
          .send(Buffer.from(result.pdfBuffer));
      }
      return sendJson(reply, 501, {
        error: result.reason,
        hint: result.hint,
        texContent: result.paper.texContent,
        bibContent: result.paper.bibContent,
        passes: result.passes,
      });
    } catch (error) {
      return sendError(reply, error instanceof Error ? error.message : "PDF compilation failed", 500);
    }
  });

  // Next returns JSON (`application/json`), which the SPA reads with response.json().
  app.post("/api/deep-research/sessions/:id/message", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    try {
      return await withProductBilling(access.auth.user.id, async () => {
        const session = await requireSession(sessionId);
        const { content, relatedNodeId, metadata, relatedArtifactIds } = parseNodeMessageRequest(await readJson(request));
        if (!isInterfaceOnlySession(session)) {
          const autoAction = await resolveUserReplyAutoAction(session, content);
          const message = await addMessage(
            sessionId,
            "user",
            content,
            metadata ?? undefined,
            relatedNodeId ?? undefined,
            relatedArtifactIds && relatedArtifactIds.length > 0 ? relatedArtifactIds : undefined,
          );
          let started = false;
          if (autoAction.mode === "resume_after_reply") {
            await updateSession(sessionId, { status: "running", pendingCheckpointId: null });
            started = runManager.isRunning(sessionId) ? false : runManager.startRun(sessionId);
          } else if (autoAction.mode === "resume_after_feedback") {
            started = runManager.isRunning(sessionId)
              ? false
              : runManager.resumeAfterConfirmation(sessionId, autoAction.nodeId, autoAction.outcome, content);
          } else {
            const ack = [
              `已收到你的补充：**${content.trim().slice(0, 120)}${content.trim().length > 120 ? "…" : ""}**`,
              "",
              session.status === "intake"
                ? "研究目标已记录。点击顶部「开始研究」，研究员会据此生成计划并推进。"
                : "这条信息已纳入当前研究的上下文，研究员会在下一步决策时参考。",
            ].join("\n");
            await addMessage(sessionId, "main_brain", ack, { source: "user_message_ack", roleId: RESEARCHER_ROLE_ID });
          }
          return sendJson(reply, 201, { message, autoAction: { mode: autoAction.mode, started } });
        }

        const shell = await ensureInterfaceShell(session);
        const relatedNode = relatedNodeId ? await getNode(relatedNodeId) : shell.researcherNode;
        const structuredArtifactIds = await createStructuredArtifacts(sessionId, relatedNode, content);
        const allArtifactIds = [...(relatedArtifactIds ?? []), ...structuredArtifactIds];
        const message = await addMessage(
          sessionId,
          "user",
          content,
          metadata ?? undefined,
          relatedNode?.id ?? undefined,
          allArtifactIds.length > 0 ? allArtifactIds : undefined,
        );
        const roleId = inferRoleId(relatedNode);
        const role = getStructuredRoleDefinition(roleId);
        const replyContent = relatedNode && relatedNode.id !== shell.researcherNode.id
          ? buildHandoffMessage(relatedNode, content)
          : role
            ? [buildTaskBoardMessage(content), "", buildStructuredRoleReply(role, content)].join("\n")
            : "The message was recorded in the structured research session shell.";
        const replyMessage = await addMessage(
          sessionId,
          "main_brain",
          replyContent,
          relatedNode
            ? buildNodeTranscriptMetadata(relatedNode, "output", {
                source: "structured_role_reply",
                interfaceOnly: true,
                roleId,
                messageType: "handoff_or_progress",
              })
            : {
                source: "structured_role_reply",
                interfaceOnly: true,
                roleId: RESEARCHER_ROLE_ID,
                messageType: "task_board_update",
              },
          relatedNode?.id ?? undefined,
          allArtifactIds.length > 0 ? allArtifactIds : undefined,
        );
        return sendJson(reply, 201, {
          message,
          reply: replyMessage,
          autoAction: {
            mode: "none",
            started: false,
            note: "Structured role coordination artifacts were updated in interface-only mode.",
          },
        });
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to add message");
    }
  });

  app.post("/api/deep-research/sessions/:id/approve", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    try {
      return await withProductBilling(access.auth.user.id, async () => {
        const body = await readJson<Record<string, unknown>>(request);
        if (!isRecord(body) || typeof body.approved !== "boolean") {
          return sendError(reply, "Missing nodeId or approved (boolean)", 400);
        }
        const nodeId = parseRequiredString(body.nodeId, "Missing nodeId or approved (boolean)");
        const feedback = parseOptionalString(body.feedback, "Invalid feedback");
        const session = await requireSession(sessionId);
        if (isInterfaceOnlySession(session)) {
          await ensureInterfaceShell(session);
          await appendEvent(sessionId, body.approved ? "approval_granted" : "approval_denied", nodeId, "user", "user", undefined, {
            feedback,
            ignored: true,
            interfaceOnly: true,
          });
          return sendJson(reply, 200, {
            success: true,
            applied: false,
            message: "Approval was recorded, but deep-research execution is disabled in interface-only mode.",
          });
        }
        if (session.status === "awaiting_user_confirmation") {
          return sendError(reply, "Session is awaiting user confirmation. Use /confirm endpoint instead.", 409);
        }
        if (body.approved) {
          await updateNode(nodeId, { status: "completed" });
          await appendEvent(sessionId, "approval_granted", nodeId, "user", undefined, undefined, { feedback });
          if (!runManager.isRunning(sessionId) && ["awaiting_approval", "running", "paused"].includes(session.status)) {
            runManager.startRun(sessionId);
          }
        } else {
          await updateNode(nodeId, { status: "failed", error: feedback || "User denied approval" });
          await appendEvent(sessionId, "approval_denied", nodeId, "user", undefined, undefined, { feedback });
        }
        return sendJson(reply, 200, { success: true, applied: true });
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to process approval");
    }
  });

  app.post("/api/deep-research/sessions/:id/confirm", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    try {
      return await withProductBilling(access.auth.user.id, async () => {
        const body = await readJson<Record<string, unknown>>(request);
        if (!isRecord(body)) return sendError(reply, "Missing required fields: nodeId, outcome", 400);
        const nodeId = parseRequiredString(body.nodeId, "Missing required fields: nodeId, outcome");
        const outcome = parseRequiredString(body.outcome, "Missing required fields: nodeId, outcome");
        const feedback = parseOptionalString(body.feedback, "Invalid feedback");
        if (!VALID_OUTCOMES.includes(outcome as ConfirmationOutcome)) {
          return sendError(reply, `Invalid outcome. Must be one of: ${VALID_OUTCOMES.join(", ")}`, 400);
        }
        const session = await requireSession(sessionId);
        if (isInterfaceOnlySession(session)) {
          await ensureInterfaceShell(session);
          await updateSession(sessionId, { status: "paused", contextTag: "planning", error: null });
          await appendEvent(sessionId, EVENT_BY_OUTCOME[outcome as ConfirmationOutcome], nodeId, "user", "user", undefined, {
            outcome,
            feedback,
            ignored: true,
            interfaceOnly: true,
          });
          return sendJson(reply, 200, {
            started: false,
            running: false,
            applied: false,
            message: "Confirmation was recorded, but deep-research execution is disabled in interface-only mode.",
          });
        }
        if (session.status !== "awaiting_user_confirmation") {
          return sendError(reply, `Session is not awaiting confirmation (status: ${session.status})`, 409);
        }
        const started = runManager.resumeAfterConfirmation(sessionId, nodeId, outcome as ConfirmationOutcome, feedback);
        return sendJson(reply, 200, { started, running: runManager.isRunning(sessionId), applied: true });
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to process confirmation");
    }
  });

  app.post("/api/deep-research/sessions/:id/run", async (request, reply) => {
    const { id: sessionId } = request.params as { id: string };
    const access = await authorizeSession(request, reply, options, sessionId);
    if (!access) return reply;
    try {
      return await withProductBilling(access.auth.user.id, async () => {
        if (billingGate.isEnforced()) await billingGate.requireResearchCredits(sessionId);
        const session = await requireSession(sessionId);
        if (isInterfaceOnlySession(session)) {
          await ensureInterfaceShell(session);
          await updateSession(sessionId, { status: "paused", contextTag: "planning", error: null });
          return sendJson(reply, 200, {
            started: false,
            running: false,
            disabled: true,
            contextTag: "planning",
            message: "Deep Research execution is disabled in interface-only mode for this session.",
          });
        }
        let action: string | undefined;
        const body = await readJson(request);
        if (isRecord(body)) action = parseOptionalString(body.action, "Invalid action");
        if (action === "skip") {
          return sendError(
            reply,
            "Context-tag-based skipping is no longer supported. Researcher-controlled node dispatch is used instead.",
            400,
          );
        }
        if (session.status === "awaiting_user_confirmation") {
          return sendError(reply, "Session is awaiting user confirmation. Use /confirm endpoint instead.", 409);
        }
        if (runManager.isRunning(sessionId)) return sendJson(reply, 200, { started: false, running: true });
        if (["awaiting_approval", "paused", "running", "failed"].includes(session.status)) {
          await updateSession(sessionId, { status: "running", error: null });
        }
        const started = runManager.startRun(sessionId);
        return sendJson(reply, 200, { started, running: runManager.isRunning(sessionId) });
      });
    } catch (error) {
      return sendDr(reply, error, "Failed to start run");
    }
  });
};
