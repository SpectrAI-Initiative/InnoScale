import { streamText } from "ai";
import { paperStageFailure } from "@/lib/ai/paper-stage-error";
import type { LanguageModel } from "ai";
import type {
  DiscussionTurn,
  DiscussionStageId,
  PaperDiscussionSharedContext,
  PaperDiscussionSessionState,
} from "./types";
import { DISCUSSION_STAGES, DISCUSSION_AGENTS } from "./roles";
import { buildDiscussionPrompt } from "./prompts";

/* 与「研究构思」一致的流式事件：阶段开始 / 增量文本 / 阶段完成。 */
export type DiscussionStreamEvent =
  | { type: "stage_start"; stageId: DiscussionStageId; roleId: string }
  | { type: "delta"; text: string }
  | { type: "turn"; turn: DiscussionTurn };

// =============================================================
// PER-STAGE TOKEN LIMITS — each role has different output needs
// =============================================================
// 2026-12-17：改为流式、不限时/不限输出预算生成，旧的按阶段 token 上限与
// 60s 阶段超时已移除——用户要求"边生成边看到内容，直到出结果"。

// =============================================================
// Retry helpers
// =============================================================
const MAX_ATTEMPTS = 2;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// =============================================================
// Run a single discussion stage
// =============================================================
export async function runPaperDiscussionStage(
  state: PaperDiscussionSessionState,
  model: LanguageModel,
  abortSignal?: AbortSignal,
  emit?: (event: DiscussionStreamEvent) => void,
): Promise<DiscussionTurn> {
  const stage = state.stages[state.currentStageIndex];
  if (!stage) {
    throw new Error(`No stage at index ${state.currentStageIndex}`);
  }

  const agentConfig = DISCUSSION_AGENTS[stage.roleId];
  const promptResult = buildDiscussionPrompt(
    agentConfig,
    state.context,
    state.transcript,
    stage.id,
  );

  // 不把客户端断连信号传给 streamText：切文章/切 tab 断开 fetch 时后台生成继续跑完，
  // 否则 AI SDK 取消 textStream 会让 for-await 抛 ERR_INVALID_STATE → 500 network error。
  const request = {
    model,
    messages: [{ role: "user" as const, content: promptResult.userContent }],
    maxRetries: 0,
  };

  const streamStage = async (system: string): Promise<string> => {
    emit?.({ type: "stage_start", stageId: stage.id, roleId: stage.roleId });
    const result = streamText({ ...request, system });
    let collected = "";
    try {
      for await (const chunk of result.textStream) {
        collected += chunk;
        emit?.({ type: "delta", text: chunk });
      }
    } catch (error) {
      // 流被提前关闭时用已收到文本收尾，不把 ERR_INVALID_STATE 当作阶段失败。
      const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : "";
      const msg = error instanceof Error ? error.message : "";
      const isStreamClose =
        code === "ERR_INVALID_STATE" ||
        code === "ERR_STREAM_PREMATURE_CLOSE" ||
        /premature close|invalid state/i.test(msg);
      if (!isStreamClose) throw error;
    }
    return collected.trim();
  };

  let text = await streamStage(promptResult.system);

  // 推理模型可能把预算全花在内部思考上、可见正文为空：整段重来。
  if (text.length < 20 && !abortSignal?.aborted) {
    text = await streamStage(
      `${promptResult.system}\n\nWrite the requested final answer directly and keep it concise. Do not spend the output budget on internal reasoning.`,
    );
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
// Run the full 6-stage discussion with per-stage retry
// =============================================================
export async function runFullPaperDiscussion(
  context: PaperDiscussionSharedContext,
  model: LanguageModel,
  onEvent: (event: DiscussionStreamEvent) => void,
  abortSignal?: AbortSignal,
): Promise<DiscussionTurn[]> {
  const state: PaperDiscussionSessionState = {
    id: "",
    context,
    stages: DISCUSSION_STAGES,
    currentStageIndex: 0,
    transcript: [],
    report: null,
    status: "running",
  };

  for (let i = 0; i < DISCUSSION_STAGES.length; i++) {
    if (abortSignal?.aborted) break;

    state.currentStageIndex = i;
    const stage = DISCUSSION_STAGES[i];

    let turn: DiscussionTurn | null = null;
    let failure = paperStageFailure(undefined);

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        turn = await runPaperDiscussionStage(state, model, abortSignal, onEvent);
        break;
      } catch (err) {
        failure = paperStageFailure(err);
        if (abortSignal?.aborted || !failure.retry) break;
        if (attempt < MAX_ATTEMPTS - 1) {
          await sleep(1000 * (attempt + 1));
        }
      }
    }

    if (abortSignal?.aborted) break;

    if (!turn) {
      console.warn("[paper-discussion] stage failed", { stage: stage.id, code: failure.code });
      // Emit error turn so frontend knows this stage failed
      const errorTurn: DiscussionTurn = {
        stageId: stage.id,
        roleId: stage.roleId,
        content: failure.message,
        timestamp: new Date().toISOString(),
        error: true,
      };
      state.transcript.push(errorTurn);
      onEvent({ type: "turn", turn: errorTurn });
      break;
    }

    state.transcript.push(turn);
    onEvent({ type: "turn", turn });
  }

  state.status = "completed";
  return state.transcript;
}
