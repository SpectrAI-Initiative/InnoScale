import { streamText } from "ai";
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

/* 流式事件：阶段开始（前端新建一段）、增量文本（前端逐字追加）、阶段完成（前端定稿）。
   这样用户看到的是"边想边写"，而不是每个阶段憋几分钟后一次性吐出整段。 */
export type IdeationStreamEvent =
  | { type: "stage_start"; stageId: IdeationStageId; roleId: string }
  | { type: "delta"; text: string }
  | { type: "turn"; turn: IdeationTurn };

// =============================================================
// Retry helpers
// 2026-12-17: 用户明确要求研究构思"不限制上下文和时间"。
// 因此移除阶段级 120s 超时与输出 token 上限，只保留用户主动停止(abortSignal)。
// =============================================================
const MAX_ATTEMPTS = 2;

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
  emit?: (event: IdeationStreamEvent) => void,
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

  // 关键：不要把客户端断连信号传给 streamText。流式生成一旦被 AI SDK 取消，
  // for-await 再读已关闭的 textStream 会抛 ERR_INVALID_STATE（表现为 network error）。
  // 用户切文章/切 tab 时浏览器会断开这次 fetch，但后台生成必须继续跑完——
  // 断连只影响"这条流不再被前端消费"，绝不能中断生成本身。
  // abortSignal 仅用于阶段之间检查（由调用方按需传入真正可中断的信号），
  // 不参与 textStream 的生命周期。
  const request = {
    model,
    messages: [{ role: "user" as const, content: promptResult.userContent }],
    maxRetries: 0,
  };

  // 流式生成：每来一段文本就推给前端追加渲染，用户看到的是持续产出的内容，
  // 而不是等整阶段跑完才突然出现一大段。不设 maxOutputTokens / 阶段超时——
  // 让模型把这一阶段的答案完整写完。
  const streamStage = async (system: string): Promise<string> => {
    // 每次开始（含推理模型空回复后的重试）都让前端新建一段，避免增量文本叠加。
    emit?.({ type: "stage_start", stageId: stage.id, roleId: stage.roleId });
    const result = streamText({ ...request, system });
    let collected = "";
    try {
      for await (const chunk of result.textStream) {
        collected += chunk;
        emit?.({ type: "delta", text: chunk });
      }
    } catch (error) {
      // 流被提前关闭（客户端断开 / SDK 内部 cancel）时，用已收到的文本收尾，
      // 不再向上抛 ERR_INVALID_STATE，避免整段被判失败并触发 500。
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

  // 推理模型可能把预算全花在内部思考上、可见正文为空：整段重来（不续写、不叠加）。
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
// Run the full 5-stage ideation pipeline with per-stage retry
// =============================================================
export async function runFullIdeation(
  context: IdeationSharedContext,
  model: LanguageModel,
  onEvent: (event: IdeationStreamEvent) => void,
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
        // 不设阶段超时：用户要求"不限时间"，唯一中断信号是用户主动停止。
        turn = await runIdeationStage(state, model, abortSignal, onEvent);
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
      const errorTurn: IdeationTurn = {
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
