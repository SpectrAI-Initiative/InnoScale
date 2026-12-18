import { streamText } from "ai";
import { expect, it, vi } from "vitest";
import { paperStageFailure } from "@/lib/ai/paper-stage-error";
import { runIdeationStage } from "./orchestrator";
import type { IdeationStreamEvent } from "./orchestrator";
import { IDEATION_STAGES } from "./roles";
import type { IdeationSessionState } from "./types";

vi.mock("ai", async (importOriginal) => ({
  ...await importOriginal<typeof import("ai")>(),
  streamText: vi.fn(),
}));

const makeState = (): IdeationSessionState => ({
  id: "test",
  context: {
    article: { id: "", title: "A sample paper", authors: [], publishedDate: "", source: "", abstract: "Abstract" },
    mode: "quick",
    locale: "en",
    retrievedEvidence: "The original experimental results.",
  },
  stages: IDEATION_STAGES,
  currentStageIndex: 0,
  transcript: [],
  report: null,
  status: "running",
});

const streamResult = (chunks: string[]) => ({
  textStream: (async function* () {
    for (const chunk of chunks) yield chunk;
  })(),
});

it("streams text incrementally and regenerates a reasoning-only stage with its original context", async () => {
  const stream = vi.mocked(streamText);
  // 第一轮：推理模型只思考、没有可见正文；第二轮：逐块吐出正文。
  stream.mockReturnValueOnce(streamResult([]) as never);
  stream.mockReturnValueOnce(streamResult(["A complete ", "hypothesis ", "grounded in the paper."]) as never);

  const events: IdeationStreamEvent[] = [];
  const turn = await runIdeationStage(makeState(), "test/model", undefined, (event) => events.push(event));

  expect(turn.content).toBe("A complete hypothesis grounded in the paper.");
  // 每个阶段开始（含重试）都发一次 stage_start，增量文本逐块推送。
  expect(events.filter((e) => e.type === "stage_start")).toHaveLength(2);
  expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text))
    .toEqual(["A complete ", "hypothesis ", "grounded in the paper."]);

  expect(stream).toHaveBeenCalledTimes(2);
  const [first, second] = stream.mock.calls.map(([request]) => request);
  // 用户要求不限输出预算：不能再设置 maxOutputTokens 截断生成。
  expect(first.maxOutputTokens).toBeUndefined();
  expect(second.maxOutputTokens).toBeUndefined();
  expect(second.messages).toEqual(first.messages);
  expect(second.system).toContain("The original experimental results.");
});

it("classifies an empty stage reply instead of reporting an unknown error", () => {
  expect(paperStageFailure(new Error("Model returned empty or trivially short response")).code)
    .toBe("empty-reply");
});
