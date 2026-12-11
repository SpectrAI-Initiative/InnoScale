import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readUIMessageStream, streamText } from "ai";
import { getAgentTurnTotals } from "./reply-usage-types";
import { createAgentReplyMeter } from "./agent-reply-usage";
import type { LanguageModelV3, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
vi.mock("./ledger", () => ({ openUsage: vi.fn(), commit: vi.fn(), releaseUnverifiedReservation: vi.fn(), ensurePeriodFreeGrant: vi.fn() }));
import { commit, releaseUnverifiedReservation, openUsage } from "./ledger";
import { meteredModel, withBillingUser } from "./model";
import { persistResearchUsage, withResearchUsage } from "./research-reply-usage";
const usage = { inputTokens: { total: 20000 }, outputTokens: { total: 1 } };
function fakeModel(resultUsage = usage) {
  return { specificationVersion: "v3", provider: "test", modelId: "test", supportedUrls: {},
    doGenerate: vi.fn(async () => ({ usage: resultUsage, content: [], warnings: [], finishReason: { unified: "stop", raw: undefined } })),
    doStream: vi.fn(),
  } as unknown as LanguageModelV3;
}
beforeEach(() => { vi.stubEnv("BILLING_ENFORCEMENT_ENABLED", "true"); vi.clearAllMocks(); });
afterEach(() => vi.unstubAllEnvs());
describe("metered model", () => {
  it("attributes settled research calls once and retries a failed message write", async () => {
    await withResearchUsage("research-1", "u1", () => withBillingUser("u1", async () => {
      const model = meteredModel(fakeModel());
      await Promise.all([model.doGenerate({ prompt: [] }), model.doGenerate({ prompt: [] })]);
      const capture = async (value: unknown) => value;
      expect(await persistResearchUsage("another-research", capture)).toBeUndefined();
      await expect(persistResearchUsage("research-1", async () => { throw new Error("write failed"); })).rejects.toThrow("write failed");
      // Two 20001-token calls settle once from the summed tokens:
      // round(40002 / 2000)/10 = 2.0, not two per-call charges.
      expect(await persistResearchUsage("research-1", capture)).toEqual({
        status: "settled", tokens: 40002, credits: 2,
      });
      expect(await persistResearchUsage("research-1", capture)).toBeUndefined();
    }));
  });
  it("requires a user before provider execution", async () => {
    const model = fakeModel();
    await expect(meteredModel(model).doGenerate({ prompt: [] })).rejects.toThrow("Missing billing");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("records usage before execution and commits real token usage", async () => {
    const model = fakeModel();
    await withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }));
    expect(openUsage).toHaveBeenCalledWith("u1", expect.any(String), undefined);
    expect(commit).toHaveBeenCalledWith("u1", expect.any(String), 20001);
  });
  it.each([false, true])("records provider usage with deferred settlement=%s", async deferred => {
    const model = fakeModel();
    const attribution = { agentRunId: "reply", agentWorkspaceId: "w1", agentSessionId: "s1" };
    const meter = createAgentReplyMeter(attribution, deferred);
    vi.mocked(model.doStream).mockResolvedValueOnce({
      stream: new ReadableStream<LanguageModelV3StreamPart>({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: "answer" });
          controller.enqueue({ type: "text-end", id: "text" });
          controller.enqueue({
            type: "finish",
            usage: usage as LanguageModelV3Usage,
            finishReason: { unified: "stop", raw: undefined },
          });
          controller.close();
        },
      }),
    });
    const result = withBillingUser("u1", () => streamText({ model: meteredModel(model), prompt: "question" }), meter);
    const stream = result.toUIMessageStream({
      generateMessageId: () => attribution.agentRunId,
      messageMetadata: ({ part }) => part.type === "finish" ? { billingUsage: meter.usage() } : undefined,
    });
    let final;
    for await (const message of readUIMessageStream({ stream })) final = message;
    if (deferred) {
      expect(openUsage).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    } else {
      expect(openUsage).toHaveBeenCalledWith("u1", expect.any(String), attribution);
      expect(commit).toHaveBeenCalledOnce();
    }
    expect(final).toMatchObject({ id: "reply", metadata: { billingUsage: { status: "settled", tokens: 20001, credits: 1 } } });
  });
  it("cancels the source and releases a hold when streaming is cancelled", async () => {
    const model = fakeModel();
    const cancel = vi.fn();
    vi.mocked(model.doStream).mockResolvedValueOnce({
      stream: new ReadableStream<LanguageModelV3StreamPart>({ cancel }),
    });
    const result = await withBillingUser("u1", () => meteredModel(model).doStream({ prompt: [] }));
    await result.stream.cancel();
    expect(cancel).toHaveBeenCalledOnce();
    expect(releaseUnverifiedReservation).toHaveBeenCalledWith("u1", expect.any(String));
    expect(commit).not.toHaveBeenCalled();
  });

  it("totals all model replies across internal continuations in one user turn", () => {
    const totals = getAgentTurnTotals([
      { id: "ask", role: "user", parts: [] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "working" }], metadata: { billingUsage: { status: "settled", tokens: 10000, credits: 0.5 } } },
      { id: "continue", role: "user", parts: [], metadata: { autoContinuation: true } },
      { id: "a2", role: "assistant", parts: [{ type: "text", text: "final answer" }], metadata: { billingUsage: { status: "pending", tokens: 20000, credits: 1 } } },
      { id: "next", role: "user", parts: [] },
    ]);
    expect([...totals]).toEqual([["a2", { status: "pending", tokens: 30000, credits: 1.5 }]]);
  });
  it("does not invoke provider when the usage record cannot be written", async () => {
    vi.mocked(openUsage).mockRejectedValueOnce(new Error("Usage record unavailable"));
    const model = fakeModel();
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("Usage record unavailable");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("releases missing-usage calls for reconciliation without charging", async () => {
    const model = fakeModel({ inputTokens: { total: undefined }, outputTokens: { total: 0 } } as unknown as typeof usage);
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("omitted usage");
    expect(commit).not.toHaveBeenCalled();
    expect(releaseUnverifiedReservation).toHaveBeenCalledWith("u1", expect.any(String));
  });
});
