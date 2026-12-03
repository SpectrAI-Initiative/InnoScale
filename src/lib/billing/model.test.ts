import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readUIMessageStream, streamText } from "ai";
import { createAgentReplyMeter } from "./agent-reply-usage";
import type { LanguageModelV3, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
vi.mock("./ledger", () => ({ reserve: vi.fn(), commit: vi.fn(), ensurePeriodFreeGrant: vi.fn() }));
import { commit, reserve } from "./ledger";
import { meteredModel, withBillingUser } from "./model";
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
  it("requires a user before provider execution", async () => {
    const model = fakeModel();
    await expect(meteredModel(model).doGenerate({ prompt: [] })).rejects.toThrow("Missing billing");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("reserves before execution and commits real token usage", async () => {
    const model = fakeModel();
    await withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }));
    expect(reserve).toHaveBeenCalledWith("u1", expect.any(String), expect.any(Number), undefined);
    expect(commit).toHaveBeenCalledWith("u1", expect.any(String), 20001);
  });
  it("exposes committed provider usage on the server-assigned streaming reply", async () => {
    const model = fakeModel();
    const attribution = { agentRunId: "reply", agentWorkspaceId: "w1", agentSessionId: "s1" };
    const meter = createAgentReplyMeter(attribution);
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
    expect(reserve).toHaveBeenCalledWith("u1", expect.any(String), expect.any(Number), attribution);
    expect(final).toMatchObject({ id: "reply", metadata: { billingUsage: { status: "settled", tokens: 20001, credits: 2 } } });
  });
  it("does not invoke provider when reservation fails", async () => {
    vi.mocked(reserve).mockRejectedValueOnce(new Error("Insufficient credits"));
    const model = fakeModel();
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("Insufficient");
    expect(model.doGenerate).not.toHaveBeenCalled();
  });
  it("surfaces missing usage without settling the hold", async () => {
    const model = fakeModel({ inputTokens: { total: undefined }, outputTokens: { total: 0 } } as unknown as typeof usage);
    await expect(withBillingUser("u1", () => meteredModel(model).doGenerate({ prompt: [] }))).rejects.toThrow("omitted usage");
    expect(commit).not.toHaveBeenCalled();
  });
});
