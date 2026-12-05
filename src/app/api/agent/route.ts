import { deriveAgentSessionTitle, isDefaultSessionName } from "@/lib/agent/session-title";
import { stageWorkspaceSkillAssets } from "@/lib/skills/workspace-skill-assets";
import { withWorkspaceAttachmentContext } from "@/lib/agent/workspace-attachments";
import { randomUUID } from "node:crypto";
import { billingGate, usageMeter } from "@/lib/runtime/billing-contract/default";
import {
  InsufficientCreditsError,
  isAgentContinuation,
  type AgentContinuationScope,
  type AgentTurnUsage,
  type ReplyUsage,
} from "@/lib/runtime/billing-contract/types";
import { NextRequest } from "next/server";
import { handleRemoteAgent, remoteAgentConfigured } from "@/lib/ai/remote-agent-proxy";
import { streamText, convertToModelMessages, UIMessage, stepCountIs } from "ai";
import { getConfiguredModelWithProvider, getModelFromOverride, isAIAvailable } from "@/lib/ai/provider";
import { createAgentTools } from "@/lib/ai/tools";
import { buildAgentSystemPrompt, buildAgentLongSystemPrompt, buildPlanSystemPrompt, buildAskSystemPrompt, buildProgressNarrationSection } from "@/lib/ai/prompts";
import { buildSkillSystemPrompt } from "@/lib/ai/skill-prompt";
import { runtimeProviderSupportsTools } from "@/lib/ai/runtime-capabilities";
import { db } from "@/lib/db";
import { skills } from "@/lib/db/schema";
import { and, eq, or, isNull } from "drizzle-orm";
import { parseSkillRow } from "@/lib/db/skills-utils";
import { ensureProjectDefaultSkills } from "@/lib/db/default-skills";
import { requirePathAccess, requireSkillAccess, requireWorkspaceAccess } from "@/lib/auth/ownership";
import { HISTORY_ID_RE } from "@/lib/storage/agent-history";
import { canUseHighRiskExecution } from "@/lib/auth/privileges";
import { jsonError } from "@/lib/api-errors";
import { isOpencodeRuntime } from "@/lib/agent-runtime";

async function billingPostHandler(req: NextRequest) {
  // AGENT_RUNTIME=opencode: agent sessions run on OpenCode through the control
  // plane's gateway, which only the embedded OpenCode app speaks. This legacy
  // route refuses; it never falls back to the loop below.
  if (isOpencodeRuntime()) {
    return jsonError(
      "This chat endpoint is not available with AGENT_RUNTIME=opencode; use the view that embeds the OpenCode app.",
      501,
    );
  }
  // 本地预览且没有真实模型 key 时，整条 Agent 流直接转发到线上 InnoScale。
  // 这会保留线上工具调用与流式事件，避免本地 model 中继丢失工具能力。
  if (remoteAgentConfigured()) return handleRemoteAgent(req);
  try {
    const { messages: uiMessages, workspaceId, cwd, skillId, paramValues, mode, llmProvider, llmModel, sessionCreatedAt, uiLocale, sessionId, sessionName } =
      await req.json();

    if (!workspaceId || !cwd || typeof cwd !== "string") {
      return new Response("Missing workspaceId or cwd", { status: 400 });
    }
    const workspaceAccess = await requireWorkspaceAccess(req, workspaceId, { personal: true });
    if (workspaceAccess instanceof Response) {
      return workspaceAccess;
    }
    const enforceCredits = billingGate.isEnforced();
    const billingSessionId = typeof sessionId === "string" && HISTORY_ID_RE.test(sessionId) ? sessionId : null;
    const billingScope: AgentContinuationScope = [
      workspaceAccess.auth.user.id, workspaceAccess.workspace.id, billingSessionId,
    ];
    const last = Array.isArray(uiMessages) ? uiMessages.at(-1) : undefined;
    const previous = Array.isArray(uiMessages) ? uiMessages.at(-2) : undefined;
    const continuation = enforceCredits && last && isAgentContinuation(last) && previous?.role === "assistant"
      ? usageMeter.verifyContinuation(billingScope, previous.id, previous.metadata?.billingContinuation) : null;
    const expires = continuation?.expires ?? Date.now() + 30 * 60 * 1000;
    const remaining = continuation ? continuation.remaining - 1 : mode === "long-agent" ? 100 : 20;
    if (enforceCredits && !continuation) {
      await billingGate.ensurePeriodGrant(workspaceAccess.auth.user.id);
      await billingGate.assertAdmissible(workspaceAccess.auth.user.id);
    }
    const pathAccess = await requirePathAccess(req, cwd);
    if (pathAccess instanceof Response) {
      return pathAccess;
    }
    const toolAccess = {
      workspaceRoot: workspaceAccess.workspace.folderPath,
      skillOwnerId: workspaceAccess.auth.user.id,
      allowHighRisk: canUseHighRiskExecution(workspaceAccess.auth),
    };

    // Validate request-level model override fields before use
    if (llmProvider !== undefined && llmModel !== undefined) {
      if (typeof llmProvider !== "string" || !llmProvider.trim()) {
        return new Response(
          "Invalid llmProvider: must be a non-empty string",
          { status: 400 }
        );
      }
      if (typeof llmModel !== "string" || !llmModel.trim()) {
        return new Response(
          "Invalid llmModel: must be a non-empty string",
          { status: 400 }
        );
      }
    } else if (llmProvider !== undefined || llmModel !== undefined) {
      return new Response(
        "Both llmProvider and llmModel must be provided together for model override",
        { status: 400 }
      );
    }

    if (!isAIAvailable()) {
      return new Response(
        "AI is not configured. Please set DEEPSEEK_API_KEY in .env.local.",
        { status: 503 }
      );
    }

    await ensureProjectDefaultSkills();

    const { providerId, model } = llmProvider && llmModel
      ? getModelFromOverride(llmProvider, llmModel)
      : await getConfiguredModelWithProvider();
    console.log(`[agent] provider=${providerId} model=${typeof model === 'string' ? model : model.modelId} override=${!!(llmProvider && llmModel)}`);
    const useTools = runtimeProviderSupportsTools(providerId);
    let systemPrompt: string;
    let tools;

    if (skillId) {
      const skillAccess = await requireSkillAccess(req, skillId);
      if (skillAccess instanceof Response) {
        return skillAccess;
      }

      // Skill mode: load skill from DB and use skill-specific prompt + tools
      const skillRows = await db
        .select()
        .from(skills)
        .where(eq(skills.id, skillId))
        .limit(1);

      if (skillRows.length === 0) {
        return new Response("Skill not found", { status: 404 });
      }

      const skill = parseSkillRow(skillRows[0]);

      if (!skill.isEnabled) {
        return new Response("Skill is disabled", { status: 403 });
      }

      // Validate workspace ownership: workspace-specific skills can only be
      // accessed from their own workspace
      if (skill.workspaceId && skill.workspaceId !== workspaceId) {
        return new Response("Skill not found", { status: 404 });
      }

      if (skillRows[0].ownerUserId === null && skill.workspaceId === null) {
        await stageWorkspaceSkillAssets(skill.slug, cwd, workspaceAccess.workspace.folderPath);
      }
      systemPrompt = buildSkillSystemPrompt(skill, cwd, paramValues || {});
      tools = await createAgentTools(
        cwd,
        skill.allowedTools,
        workspaceId,
        sessionCreatedAt,
        false,
        toolAccess,
      );
    } else if (mode === "plan") {
      // Plan mode: read-only tools, focus on analysis and planning
      systemPrompt = buildPlanSystemPrompt(cwd);
      tools = await createAgentTools(
        cwd,
        ["readFile", "listDirectory", "grep"],
        workspaceId,
        sessionCreatedAt,
        false,
        toolAccess,
      );
    } else if (mode === "ask") {
      // Ask mode: read-only tools, can read files but never write or execute
      systemPrompt = buildAskSystemPrompt(cwd);
      tools = await createAgentTools(
        cwd,
        ["readFile", "listDirectory", "grep"],
        workspaceId,
        sessionCreatedAt,
        false,
        toolAccess,
      );
    } else {
      // Agent modes ("agent" (default), "long-agent", or legacy "agent"): load skill catalog
      let skillCatalog: { slug: string; name: string; description: string | null }[] | undefined;
      try {
        const skillRows = await db
          .select({
            slug: skills.slug,
            name: skills.name,
            description: skills.description,
          })
          .from(skills)
          .where(
            and(
              eq(skills.isEnabled, true),
              workspaceId
                ? or(
                    isNull(skills.workspaceId),
                    eq(skills.workspaceId, workspaceId)
                  )
                : isNull(skills.workspaceId)
            )
          );
        if (skillRows.length > 0) {
          skillCatalog = skillRows;
        }
      } catch {
        // Skills table might not exist yet; proceed without catalog
      }

      if (mode === "long-agent") {
        // Long Agent: research execution pipeline mode — enhanced prompt
        systemPrompt = buildAgentLongSystemPrompt(cwd, skillCatalog, { noTools: !useTools });
      } else {
        // Agent (default): standard agent mode
        systemPrompt = buildAgentSystemPrompt(cwd, skillCatalog, { noTools: !useTools });
      }
      tools = await createAgentTools(
        cwd,
        undefined,
        workspaceId,
        sessionCreatedAt,
        mode === "long-agent",
        toolAccess,
      );
    }

    // Sanitize UI messages: remove tool invocation parts with missing input
    // to prevent 400 errors from the API (tool_use.input: Field required)
    const sanitizedMessages = (uiMessages as UIMessage[]).map((msg) => ({
      ...msg,
      parts: msg.parts?.filter((part) => {
        const p = part as Record<string, unknown>;
        const type = p.type as string | undefined;
        if (type && (type.startsWith("tool-") || type === "dynamic-tool")) {
          return p.input !== undefined;
        }
        return true;
      }),
    })) as UIMessage[];

    // Strip historical auto-continue messages to conserve context window.
    // Keep the last one (current trigger) but remove all earlier "Continue"/"继续" user messages.
    const AUTO_CONTINUE_TEXTS = new Set(["Continue", "继续"]);
    const collapsedMessages = sanitizedMessages.filter((msg, idx) => {
      if (msg.role !== "user") return true;
      const text = msg.parts
        ?.filter((p) => (p as Record<string, unknown>).type === "text")
        .map((p) => (p as Record<string, string>).text)
        .join("")
        .trim();
      if (!text || !AUTO_CONTINUE_TEXTS.has(text)) return true;
      // Keep the very last message (the current auto-continue trigger)
      if (idx === sanitizedMessages.length - 1) return true;
      return false;
    });

    const modelMessages = await convertToModelMessages(collapsedMessages.map(withWorkspaceAttachmentContext));

    const DEFAULT_MAX_STEPS = 50;
    const LONG_AGENT_MAX_STEPS = 200;
    const MAX_STEPS_UPPER_BOUND = 200;
    const parsedSteps = parseInt(process.env.AGENT_MAX_STEPS || "", 10);
    const envMaxSteps = Number.isFinite(parsedSteps) && parsedSteps > 0
      ? Math.min(parsedSteps, MAX_STEPS_UPPER_BOUND)
      : undefined;
    const maxSteps = mode === "long-agent"
      ? (envMaxSteps ?? LONG_AGENT_MAX_STEPS)
      : (envMaxSteps ?? DEFAULT_MAX_STEPS);

    // Skip tools for providers that don't support tool calling (e.g. vLLM without --enable-auto-tool-choice)

    systemPrompt += buildProgressNarrationSection(
      typeof uiLocale === "string" ? uiLocale : undefined
    );

    if (continuation && !await usageMeter.consumeContinuation(workspaceAccess.auth.user.id, previous.id)) {
      return new Response("Agent continuation already used", { status: 409 });
    }
    const firstQuestion = collapsedMessages.find(message => message.role === "user");
    const firstText = firstQuestion?.parts?.filter(part => part.type === "text").map(part => part.text).join(" ") ?? "";
    const namedSession = typeof sessionName === "string" ? sessionName.trim() : "";
    const sourceTitle = (isDefaultSessionName(namedSession) ? deriveAgentSessionTitle(firstText) || namedSession : namedSession)
      .slice(0, 160) || "未命名对话";
    const runId = randomUUID();
    const reply = usageMeter.createReplyMeter({
      agentRunId: runId,
      agentWorkspaceId: workspaceAccess.workspace.id,
      agentSessionId: billingSessionId,
    }, true);
    let interrupted = false;
    let hasReplyText = false;
    let settledUsage: ReplyUsage | undefined;
    let nextReceipt: string | undefined;
    const result = billingGate.runWithUser(workspaceAccess.auth.user.id, () => streamText({
      model,
      system: systemPrompt,
      messages: modelMessages,
      ...(useTools ? { tools } : {}),
      stopWhen: stepCountIs(maxSteps),
      abortSignal: req.signal,
      experimental_transform: () => new TransformStream({
        async transform(part, controller) {
          if (part.type === "error" || part.type === "abort") interrupted = true;
          if (part.type === "text-delta" && part.text.trim()) hasReplyText = true;
          if (part.type === "finish" && !interrupted && !req.signal.aborted) {
            const current = reply.usage();
            const previousUsage = continuation?.usage;
            if (enforceCredits && current?.status === "settled") {
              const usage: AgentTurnUsage = {
                tokens: current.tokens + (previousUsage?.tokens ?? 0),
                credits: current.credits + (previousUsage?.credits ?? 0),
              };
              if (part.finishReason === "tool-calls" && remaining > 0) {
                nextReceipt = usageMeter.issueContinuation(billingScope, runId, expires, remaining, usage);
              } else if (part.finishReason === "stop" && hasReplyText) {
                await usageMeter.settleTurn(workspaceAccess.auth.user.id, reply.attribution, usage, req.signal, `Agent · ${sourceTitle}`);
                settledUsage = { status: "settled", ...usage };
              }
            }
            const incomplete = part.finishReason === "tool-calls"
              ? enforceCredits && !nextReceipt
              : part.finishReason !== "stop" || !hasReplyText || (enforceCredits && !settledUsage);
            if (incomplete) {
              controller.enqueue({ type: "error", error: new Error("Agent execution ended before a complete reply") });
            }
          }
          controller.enqueue(part);
        },
      }),
      onError({ error }) {
        console.error("Agent stream error:", error);
      },
    }), reply);

    // Resolve the model ID string for cost tracking on the client side
    const modelIdStr = typeof model === "string" ? model : model.modelId;

    return result.toUIMessageStreamResponse({
      generateMessageId: () => runId,
      onError: error => error instanceof InsufficientCreditsError ? error.message : "Agent execution failed.",
      messageMetadata: ({ part }) => {
        if (part.type !== "finish") return;
        return {
          ...(settledUsage && { billingUsage: settledUsage }),
          ...(nextReceipt && { billingContinuation: nextReceipt }),
        };
      },
      headers: {
        "X-Agent-Model": modelIdStr,
        "X-Agent-Provider": providerId,
      },
    });
  } catch (error) {
    if (error instanceof InsufficientCreditsError) return new Response(error.message, { status: 402 });
    console.error("Agent error:", error);
    return new Response(
      error instanceof Error ? error.message : "Agent failed",
      { status: 500 }
    );
  }
}

export async function POST(...args: Parameters<typeof billingPostHandler>) {
  const [request] = args;
  if (billingGate.isEnforced()) {
    const body = await request.clone().json().catch(() => null);
    const last = Array.isArray(body?.messages) ? body.messages.at(-1) : undefined;
    // The handler verifies the prior server receipt before bypassing the balance check.
    if (last && isAgentContinuation(last)) return billingPostHandler(request);
  }
  return billingGate.guardRequest(request, () => billingPostHandler(request));
}
