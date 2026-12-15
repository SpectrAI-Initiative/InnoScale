import { afterEach, describe, expect, it, vi } from "vitest";
import { createTelemetryClient, MAX_TARGET_VALUE_CHARS } from "./client";
import { clearTelemetryRuntimeContext, clearTelemetryWorkspaceContext, setTelemetryRuntimeContext, setTelemetryWorkspaceContext } from "./context";

describe("createTelemetryClient", () => {
  afterEach(() => {
    vi.useRealTimers();
    clearTelemetryWorkspaceContext();
    clearTelemetryRuntimeContext();
  });

  it("increments uiSeq, deduplicates rapid clicks within 300ms, and attaches business context", async () => {
    let nowMs = 1_000;
    const sentBodies: Array<{ clientSessionId: string; events: Array<Record<string, unknown>> }> = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ accepted: 2 }), { status: 202 });
    });

    setTelemetryWorkspaceContext({
      workspaceId: "ws_123",
      productSessionId: "sess_456",
      shellView: "agent",
    });
    setTelemetryRuntimeContext({
      opencodeSessionId: "oc_789",
      runtimePin: "2.1.4",
    });

    const client = createTelemetryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => nowMs,
      getPathname: () => "/workspace/ws_123",
      storage: null,
      flushBatchSize: 10,
    });

    expect(client.trackButtonClick("session.agent.create", { uiZone: "rail", label: "新建对话" })).toBe(true);
    nowMs += 100;
    expect(client.trackButtonClick("session.agent.create", { uiZone: "rail", label: "新建对话" })).toBe(false);
    nowMs += 250;
    expect(client.trackButtonClick("session.agent.select", { uiZone: "rail", label: "对话 2", targetId: "sess_2" })).toBe(true);

    await client.flushNow({ reason: "manual" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sentBodies[0]?.events).toHaveLength(2);
    expect(sentBodies[0]?.events[0]).toMatchObject({
      uiSeq: 1,
      actionId: "session.agent.create",
      context: {
        routePattern: "/workspace/:workspaceId",
        shellView: "agent",
        uiZone: "rail",
        workspaceId: "ws_123",
        productSessionId: "sess_456",
        opencodeSessionId: "oc_789",
        runtimePin: "2.1.4",
      },
      target: { label: "新建对话" },
    });
    expect(sentBodies[0]?.events[1]).toMatchObject({
      uiSeq: 2,
      actionId: "session.agent.select",
      target: { label: "对话 2", targetId: "sess_2" },
    });
  });

  it("flushes immediately on batch size and on 5s interval timer", async () => {
    vi.useFakeTimers();
    let nowMs = 1_000;
    const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));

    const client = createTelemetryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => nowMs,
      storage: null,
      flushBatchSize: 3,
      flushIntervalMs: 5_000,
    });

    client.trackButtonClick("session.agent.create", { uiZone: "rail" });
    nowMs += 500;
    client.trackButtonClick("nav.skills.open", { uiZone: "header" });
    expect(fetchImpl).not.toHaveBeenCalled();

    nowMs += 500;
    client.trackButtonClick("nav.library.open", { uiZone: "header" });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    nowMs += 500;
    client.trackButtonClick("nav.agent.back", { uiZone: "header" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("performs zero network calls on flushNow when queue is empty and does not block logout on slow fetch", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn(() => new Promise<Response>(() => {}));
    const client = createTelemetryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: null,
    });

    await client.flushNow({ reason: "logout", timeoutMs: 800 });
    expect(fetchImpl).not.toHaveBeenCalled();

    client.trackButtonClick("auth.logout", { uiZone: "auth", label: "退出登录" });
    let resolved = false;
    const pending = client.flushNow({ reason: "logout", timeoutMs: 800 }).then(() => {
      resolved = true;
    });

    await vi.advanceTimersByTimeAsync(799);
    expect(resolved).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(resolved).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("drains queue once via sendBeacon when visibilitychange and pagehide fire sequentially, and falls back to keepalive fetch when sendBeacon returns false", async () => {
    let nowMs = 1_000;
    const beaconCalls: Array<{ url: string; data: BodyInit }> = [];
    const sendBeaconImpl = vi.fn((url: string, data: BodyInit) => {
      beaconCalls.push({ url, data });
      return true;
    });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));

    const client = createTelemetryClient({
      sendBeaconImpl,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => nowMs,
      storage: null,
    });

    client.trackButtonClick("session.agent.create", { uiZone: "rail" });
    client.flushBeacon("visibility_hidden");
    client.flushBeacon("page_hide");

    expect(sendBeaconImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(client.getQueueSize()).toBe(0);

    const failingBeacon = vi.fn(() => false);
    const clientFallback = createTelemetryClient({
      sendBeaconImpl: failingBeacon,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => (nowMs += 1_000),
      storage: null,
    });
    clientFallback.trackButtonClick("preview.close", { uiZone: "preview" });
    clientFallback.flushBeacon("page_hide");

    expect(failingBeacon).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/telemetry/events",
      expect.objectContaining({ method: "POST", keepalive: true, credentials: "include" }),
    );
  });

  it("chunks payloads by 48 KiB byte limit and drops 401/429 silently without retry", async () => {
    let nowMs = 1_000;
    const payloads: string[] = [];
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      payloads.push(String(init?.body));
      return new Response(null, { status: 401 });
    });

    const client = createTelemetryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => (nowMs += 400),
      storage: null,
      maxRequestBytes: 1_200,
      maxRequestEvents: 50,
    });

    for (let i = 0; i < 6; i += 1) {
      client.trackButtonClick("session.agent.select", {
        uiZone: "rail",
        label: `按钮_${i}_${"a".repeat(50)}`,
        targetId: `id_${i}`,
      });
    }

    await expect(client.flushNow({ reason: "manual" })).resolves.toBeUndefined();
    expect(payloads.length).toBeGreaterThan(1);
    for (const body of payloads) {
      expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(1_200);
    }
    // 401 is dropped without retry
    expect(fetchImpl).toHaveBeenCalledTimes(payloads.length);
  });

  it("normalizes and caps rename fromValue and toValue on target payloads", async () => {
    const sentBodies: Array<{ events: Array<{ actionId: string; target?: Record<string, unknown> }> }> = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
    });

    const client = createTelemetryClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => 2_000,
      getPathname: () => "/workspace/ws_123",
      storage: null,
    });

    const longNextName = `新名称_${"a".repeat(200)}`;
    expect(
      client.trackButtonClick("session.agent.rename", {
        uiZone: "rail",
        label: "重命名",
        targetId: "sess_1",
        fromValue: "  旧名称 \n  第一版  ",
        toValue: longNextName,
      }),
    ).toBe(true);

    await client.flushNow({ reason: "manual" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const evt = sentBodies[0]?.events[0];
    expect(evt?.actionId).toBe("session.agent.rename");
    expect(evt?.target).toEqual({
      label: "重命名",
      targetId: "sess_1",
      fromValue: "旧名称 第一版",
      toValue: longNextName.slice(0, MAX_TARGET_VALUE_CHARS),
    });
  });
});
