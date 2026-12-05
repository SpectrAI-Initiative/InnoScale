import { afterEach, expect, it, vi } from "vitest";
import { agentStreamManager } from "./agent-stream-manager";

afterEach(() => {
  agentStreamManager.cleanup("workspace:session");
  vi.unstubAllGlobals();
});

it("delivers live updates on return to a conversation without waiting for local storage", async () => {
  const key = "workspace:session";
  const persist = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: persist });
  // Simulate a busy browser where the periodic idle writes have not run.
  vi.stubGlobal("requestIdleCallback", vi.fn());
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { writer = controller; },
  });
  const enqueue = (chunk: unknown) =>
    writer.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));

  agentStreamManager.register(key, "agent-messages");
  const consume = agentStreamManager.consumeInBackground(key, stream);
  const onUpdate = vi.fn();
  const onDone = vi.fn();
  const unsubscribe = agentStreamManager.subscribe(key, onUpdate, onDone);
  try {
    enqueue({ type: "start", messageId: "reply" });
    enqueue({ type: "text-start", id: "text" });
    enqueue({ type: "text-delta", id: "text", delta: "研究" });
    await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledTimes(1));
    expect(agentStreamManager.getMessages(key)[0]?.parts)
      .toContainEqual(expect.objectContaining({ text: "研究" }));
    const firstUpdateCount = onUpdate.mock.calls.length;

    enqueue({ type: "text-delta", id: "text", delta: "已继续" });
    await vi.waitFor(() => expect(onUpdate.mock.calls.length).toBeGreaterThan(firstUpdateCount));
    expect(agentStreamManager.getMessages(key)[0].parts)
      .toContainEqual(expect.objectContaining({ text: "研究已继续" }));
    expect(persist).not.toHaveBeenCalled();
    expect(agentStreamManager.isActive(key)).toBe(true);
  } finally {
    writer.close();
    await consume;
    unsubscribe();
  }
  expect(persist).toHaveBeenCalledTimes(1);
  expect(onDone).toHaveBeenCalledTimes(1);
  expect(agentStreamManager.isActive(key)).toBe(false);
});
