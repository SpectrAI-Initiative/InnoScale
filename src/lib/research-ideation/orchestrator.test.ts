import { generateText } from "ai";
import { expect, it, vi } from "vitest";
import { paperStageFailure } from "@/lib/ai/paper-stage-error";
import { runIdeationStage } from "./orchestrator";
import { IDEATION_STAGES } from "./roles";
import type { IdeationSessionState } from "./types";

vi.mock("ai", async (importOriginal) => ({
  ...await importOriginal<typeof import("ai")>(),
  generateText: vi.fn(),
}));

it("regenerates a reasoning-only stage with its original context and a larger output budget", async () => {
  const state: IdeationSessionState = {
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
  };
  const generate = vi.mocked(generateText);
  generate.mockImplementationOnce(async () => ({ text: "", finishReason: "length" }) as never);
  generate.mockImplementationOnce(async () => ({
    text: "A complete hypothesis grounded in the paper.",
    finishReason: "stop",
  }) as never);

  const turn = await runIdeationStage(state, "test/model");

  expect(turn.content).toBe("A complete hypothesis grounded in the paper.");
  expect(generate).toHaveBeenCalledTimes(2);
  const [first, second] = generate.mock.calls.map(([request]) => request);
  expect(first.maxOutputTokens).toBe(2500);
  expect(second.maxOutputTokens).toBe(8192);
  expect(second.messages).toEqual(first.messages);
  expect(second.system).toContain("The original experimental results.");
});

it("classifies an empty stage reply instead of reporting an unknown error", () => {
  expect(paperStageFailure(new Error("Model returned empty or trivially short response")).code)
    .toBe("empty-reply");
});
