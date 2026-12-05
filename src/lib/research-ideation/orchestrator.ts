import { generateText } from "ai";
import { paperStageFailure } from "@/lib/ai/paper-stage-error";
import type { LanguageModel } from "ai";
import type {
  IdeationTurn,
  IdeationStageId,
  IdeationSharedContext,
  IdeationSessionState,
} from "./types";
import { IDEATION_STAGES, IDEATION_AGENTS } from "./roles";
import { buildIdeationPrompt } from "./prompts";
import { continueTruncatedResponse } from "@/lib/ai/continue-truncated";

// =============================================================
// PER-STAGE TOKEN LIMITS — each role has different output needs
// =============================================================
const STAGE_TOKEN_LIMITS: Record<IdeationStageId, { quick: number; full: number }> = {
  hypothesis_generation: { quick: 2500, full: 5000 },
  feasibility_review:    { quick: 2500, full: 5000 },
  experiment_design:     { quick: 2500, full: 5000 },
  review:                { quick: 2000, full: 4000 },
  final_report:          { quick: 4000, full: 8000 },
};

// =============================================================
// Retry helpers
// =============================================================
const MAX_ATTEMPTS = 2;
const STAGE_TIMEOUT_MS = 120_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// =============================================================
// Run a single ideation stage
// =============================================================
export async function runIdeationStage(
  state: IdeationSessionState,
  model: LanguageModel,
  abortSignal?: AbortSignal,
): Promise<IdeationTurn> {
  const stage = state.stages[state.currentStageIndex];
  if (!stage) {
    throw new Error(`No stage at index ${state.currentStageIndex}`);
  }

  const agentConfig = IDEATION_AGENTS[stage.roleId];
  const promptResult = buildIdeationPrompt(
    agentConfig,
    state.context,
    state.transcript,
    stage.id,
  );

  const tokenLimit = STAGE_TOKEN_LIMITS[stage.id][state.context.mode];

  const request = {
    model,
    system: promptResult.system,
    messages: [{ role: "user" as const, content: promptResult.userContent }],
    maxRetries: 0,
    abortSignal,
  };
  let outputTokens = tokenLimit;
  let result = await generateText({ ...request, maxOutputTokens: outputTokens });
  let text = result.text.trim();

  // Reasoning can exhaust the output budget before any visible answer starts.
  // Regenerate from the complete paper context instead of continuing an empty reply.
  if (text.length < 20 && !abortSignal?.aborted) {
    outputTokens = 8_192;
    result = await generateText({
      ...request,
      system: `${request.system}\n\nWrite the requested final answer directly and keep it concise.`,
      maxOutputTokens: outputTokens,
    });
    text = result.text.trim();
  }

  if (text.length >= 20 && result.finishReason === "length" && !abortSignal?.aborted) {
    const continuationPrompt = `Begin your analysis of the paper "${state.context.article.title}".${state.context.userSeed ? ` The user's research seed idea: "${state.context.userSeed}"` : ""}`;
    text = await continueTruncatedResponse({
      model,
      systemPrompt: promptResult.system,
      originalPrompt: continuationPrompt,
      partialResponse: text,
      continuationTokens: Math.ceil(outputTokens * 0.4),
      abortSignal,
    });
  }

  if (text.length < 20) {
    throw new Error("Model returned empty or trivially short response");
  }

  return {
    stageId: stage.id,
    roleId: stage.roleId,
    content: text,
    timestamp: new Date().toISOString(),
  };
}

// =============================================================
// Run the full 5-stage ideation pipeline with per-stage retry
// =============================================================
export async function runFullIdeation(
  context: IdeationSharedContext,
  model: LanguageModel,
  onTurnComplete: (turn: IdeationTurn) => void,
  abortSignal?: AbortSignal,
): Promise<IdeationTurn[]> {
  const state: IdeationSessionState = {
    id: "",
    context,
    stages: IDEATION_STAGES,
    currentStageIndex: 0,
    transcript: [],
    report: null,
    status: "running",
  };

  for (let i = 0; i < IDEATION_STAGES.length; i++) {
    if (abortSignal?.aborted) break;

    state.currentStageIndex = i;
    const stage = IDEATION_STAGES[i];

    let turn: IdeationTurn | null = null;
    let failure = paperStageFailure(undefined);
    let errorDetails: { errorType?: string; errorCode?: string; frames?: string[] } | undefined;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        const timeout = AbortSignal.timeout(STAGE_TIMEOUT_MS);
        const signal = abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout;
        try {
          turn = await runIdeationStage(state, model, signal);
        } catch (error) {
          throw timeout.aborted ? timeout.reason : error;
        }
        break;
      } catch (err) {
        failure = paperStageFailure(err);
        if (failure.code === "unknown" && err instanceof Error) {
          const errorCode = "code" in err && typeof err.code === "string" && /^[A-Z0-9_]{1,40}$/.test(err.code)
            ? err.code
            : undefined;
          errorDetails = {
            errorType: /^[a-zA-Z0-9_]{1,80}$/.test(err.name) ? err.name : undefined,
            errorCode,
            frames: err.stack?.match(/(?:\/app\/|node:)[a-zA-Z0-9_./:-]+:\d+:\d+/g)?.slice(0, 4),
          };
        }
        if (abortSignal?.aborted || !failure.retry) break;
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(1000 * (attempt + 1));
        }
      }
    }

    if (abortSignal?.aborted) break;

    if (!turn) {
      console.warn("[paper-ideation] stage failed", { stage: stage.id, code: failure.code, ...errorDetails });
      // Emit error turn so frontend knows this stage failed
      const errorTurn: IdeationTurn = {
        stageId: stage.id,
        roleId: stage.roleId,
        content: failure.message,
        timestamp: new Date().toISOString(),
        error: true,
      };
      state.transcript.push(errorTurn);
      onTurnComplete(errorTurn);
      break;
    }

    state.transcript.push(turn);
    onTurnComplete(turn);
  }

  state.status = "completed";
  return state.transcript;
}
