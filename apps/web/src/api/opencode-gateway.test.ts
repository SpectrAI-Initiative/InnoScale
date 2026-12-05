import { describe, expect, it } from "vitest";
import { createMockApi } from "./mock/handler";
import { createManualScheduler } from "./mock/scheduler";
import { MOCK_TIMING, type MockScenario } from "./mock/scenarios";
import type { MockRequest, MockResponse } from "./mock/types";
import type { MockAssistantMessage, MockMessage, MockToolPart } from "./mock/opencode-gateway";

const RUNTIME = "/api/workspaces/ws_demo/agent-sessions/ses_demo_1/runtime";
const GATEWAY = "/api/opencode";
const SESSION = `${GATEWAY}/session/oc_ses_demo_1`;

interface Event {
  type: string;
  // Payload shapes vary by event; the tests read the fields they care about.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
}

function request(method: string, path: string, body?: unknown): MockRequest {
  return { method, path, query: new URLSearchParams(), body: body ?? null };
}

function setup(scenario: MockScenario) {
  const scheduler = createManualScheduler();
  const api = createMockApi({ scenario, latencyMs: 0, now: scheduler.now, scheduler });
  return { api, scheduler };
}

/** Lets stream readers and other promise callbacks run what the mock just emitted. */
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

/** Reads a server-sent event stream in the background; `done` resolves when the server closes it. */
function collect(response: MockResponse) {
  const events: Event[] = [];
  const stream = response.stream;
  if (!stream) throw new Error(`expected a stream, got status ${response.status}`);
  const done = (async () => {
    for await (const frame of stream) {
      for (const line of frame.split("\n")) {
        if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
      }
    }
  })();
  return { events, done };
}

const prompt = (text: string) => request("POST", `${SESSION}/prompt`, { parts: [{ type: "text", text }] });

/** The id of the n-th permission the Gateway asked for. */
function askedId(events: Event[], index = 0): string {
  const event = events.filter((candidate) => candidate.type === "permission.asked")[index];
  if (!event) throw new Error(`expected permission.asked #${index}`);
  return event.payload.id as string;
}

const reply = (id: string, response: "once" | "always" | "reject") => request("POST", `${GATEWAY}/permission/${id}/reply`, { response });

async function openReady(api: ReturnType<typeof createMockApi>): Promise<void> {
  await expect(api.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });
}

describe("mock Gateway: the scripted conversation", () => {
  it("streams a reply and asks for permission before it runs the tool", async () => {
    const { api, scheduler } = setup("ok");
    await openReady(api);
    const { events } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();
    expect(events.map((event) => event.type)).toEqual(["server.connected"]);

    const accepted = await api.handle(prompt("列出当前目录"));
    expect(accepted.status).toBe(200);
    expect((accepted.body as { info: MockAssistantMessage }).info).toMatchObject({ role: "assistant", error: null, parts: [] });

    await scheduler.advance(2_000);
    await settle();
    expect(events.find((event) => event.type === "permission.asked")?.payload).toMatchObject({
      sessionID: "oc_ses_demo_1",
      permission: "bash",
      title: "ls -la",
      always: true,
      metadata: { command: "ls -la" },
    });
    // Nothing ran before the user answered.
    expect(events.filter((event) => event.type === "message.part.updated").map((event) => event.payload.part.state?.status)).not.toContain("running");

    await api.handle(reply(askedId(events), "once"));
    await scheduler.advance(10_000);
    await settle();

    expect(events.at(-1)).toMatchObject({ type: "session.idle", payload: { sessionID: "oc_ses_demo_1" } });
    const textEvents = events.filter((event) => event.type === "message.part.updated" && event.payload.part.type === "text");
    expect(textEvents.length).toBeGreaterThan(5);
    const lengths = textEvents.map((event) => event.payload.part.text.length as number);
    expect([...lengths].sort((a, b) => a - b)).toEqual(lengths);

    const messages = (await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[];
    const turn = messages.slice(-2);
    expect(turn[0]).toMatchObject({ role: "user", parts: [{ type: "text", text: "列出当前目录" }] });
    const assistant = turn[1] as MockAssistantMessage;
    expect(assistant.error).toBeNull();
    expect(assistant.time.completed).not.toBeNull();
    expect(assistant.parts.map((part) => part.type)).toEqual(["reasoning", "tool", "text"]);
    const tool = assistant.parts[1] as MockToolPart;
    expect(tool).toMatchObject({ tool: "bash" });
    expect(tool.state).toMatchObject({ status: "completed", output: expect.stringContaining("README.md") });
    expect(assistant.parts[2]).toMatchObject({ type: "text", text: expect.stringContaining("当前目录") });
  });

  it("tells a page that subscribes mid-run what it missed", async () => {
    const { api, scheduler } = setup("ok");
    await openReady(api);
    await api.handle(prompt("列出当前目录"));
    await scheduler.advance(2_000);
    await settle();

    // The App remounts (reload, or the shell mounting it again) while the tool waits for the user.
    const { events } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();
    expect(events.map((event) => event.type)).toEqual(["server.connected", "session.status", "permission.asked"]);
    expect(events[1].payload).toMatchObject({ sessionID: "oc_ses_demo_1", status: { type: "busy" } });
    expect(events[2].payload).toMatchObject({ sessionID: "oc_ses_demo_1", permission: "bash", always: true });

    await api.handle(reply(events[2].payload.id as string, "once"));
    await scheduler.advance(10_000);
    await settle();
    expect(events.at(-1)).toMatchObject({ type: "session.idle" });
  });

  it("does not run the tool when the permission is rejected, and asks again next time", async () => {
    const { api, scheduler } = setup("ok");
    await openReady(api);
    const { events } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    await api.handle(prompt("列出当前目录"));
    await scheduler.advance(2_000);
    await settle();
    await api.handle(reply(askedId(events), "reject"));
    await scheduler.advance(10_000);
    await settle();
    expect(events.find((event) => event.type === "permission.updated")?.payload.response).toBe("reject");

    let messages = (await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[];
    let assistant = messages.at(-1) as MockAssistantMessage;
    expect((assistant.parts[1] as MockToolPart).state).toMatchObject({ status: "error", error: "Permission rejected" });
    expect(assistant.parts[2]).toMatchObject({ type: "text", text: expect.stringContaining("没有执行") });

    // "reject" is a one-off answer: the next turn asks again.
    await api.handle(prompt("再试一次"));
    await scheduler.advance(2_000);
    await settle();
    expect(events.filter((event) => event.type === "permission.asked")).toHaveLength(2);
    await api.handle(reply(askedId(events, 1), "always"));
    await scheduler.advance(10_000);
    await settle();

    await api.handle(prompt("还有一次"));
    await scheduler.advance(10_000);
    await settle();
    expect(events.filter((event) => event.type === "permission.asked")).toHaveLength(2);
    messages = (await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[];
    assistant = messages.at(-1) as MockAssistantMessage;
    expect((assistant.parts[1] as MockToolPart).state.status).toBe("completed");
  });

  it("stops a turn on abort and keeps what was streamed so far", async () => {
    const { api, scheduler } = setup("ok");
    await openReady(api);
    const { events } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    await api.handle(prompt("列出当前目录"));
    await scheduler.advance(1_400);
    await settle();
    await expect(api.handle(request("POST", `${SESSION}/abort`))).resolves.toMatchObject({ status: 200 });
    await expect(api.handle(request("POST", `${SESSION}/abort`))).resolves.toMatchObject({ status: 404 });
    await settle();

    const before = events.length;
    await scheduler.advance(10_000);
    await settle();
    expect(events.slice(before)).toEqual([]);

    const messages = (await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[];
    const assistant = messages.at(-1) as MockAssistantMessage;
    expect(assistant.error).toMatchObject({ name: "MessageAbortedError" });
    expect(events.at(-1)).toMatchObject({ type: "session.idle" });
  });

  it("refuses a prompt without text, and a second prompt while the turn is running", async () => {
    const { api } = setup("ok");
    await openReady(api);
    await expect(api.handle(request("POST", `${SESSION}/prompt`, { parts: [] }))).resolves.toMatchObject({ status: 400 });
    await expect(api.handle(prompt("列出当前目录"))).resolves.toMatchObject({ status: 200 });
    await expect(api.handle(prompt("再来"))).resolves.toMatchObject({ status: 409, body: { code: "session_busy" } });
    await expect(
      api.handle(request("POST", `${GATEWAY}/permission/per_missing/reply`, { response: "once" })),
    ).resolves.toMatchObject({ status: 404 });
  });

  it("serves health, session info, history and a 404 for unknown routes", async () => {
    const { api } = setup("ok");
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toMatchObject({ status: 200, body: { healthy: true } });
    await openReady(api);
    await expect(api.handle(request("GET", SESSION))).resolves.toMatchObject({ status: 200, body: { id: "oc_ses_demo_1", directory: expect.any(String) } });
    const history = await api.handle(request("GET", `${SESSION}/message`));
    expect((history.body as MockMessage[]).map((message) => message.role)).toEqual(["user", "assistant"]);
    // "Agent 3" has no history yet.
    await api.handle(request("POST", "/api/workspaces/ws_demo/agent-sessions/ses_demo_3/runtime", { intent: "open" }));
    expect((await api.handle(request("GET", `${GATEWAY}/session/oc_ses_demo_3/message`))).body).toEqual([]);
    await expect(api.handle(request("GET", `${GATEWAY}/nope`))).resolves.toMatchObject({ status: 404 });
  });
});

describe("mock Gateway: sessions the control plane does not let through", () => {
  it("billing-midway: suspends the account while the App is mounted, then restores on continue", async () => {
    const { api, scheduler } = setup("billing-midway");
    await openReady(api);
    const { events, done } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    await scheduler.advance(MOCK_TIMING.billingMidwayMs);
    await settle();
    await expect(done).resolves.toBeUndefined();
    expect(events.length).toBeGreaterThan(0);

    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({
      status: 402,
      body: { code: "billing_rejected", billing: { status: "suspended", reason: "overdue", currency: "CNY", balance: "-12.40" } },
    });
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toMatchObject({ status: 402 });
    await expect(api.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({ status: 402 });

    await expect(api.handle(request("POST", RUNTIME, { intent: "continue" }))).resolves.toMatchObject({ status: 202, body: { state: "starting" } });
    await scheduler.advance(MOCK_TIMING.startMs);
    await openReady(api);
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toMatchObject({ status: 200, body: { healthy: true } });
    // The conversation survived the suspension.
    expect(((await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[]).length).toBe(2);
  });

  it("sandbox-recycled: the sandbox goes away and comes back with its history", async () => {
    const { api, scheduler } = setup("sandbox-recycled");
    await openReady(api);
    const { done } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    await scheduler.advance(MOCK_TIMING.recycleMs);
    await settle();
    await expect(done).resolves.toBeUndefined();
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "cold", opencodeSessionId: null } });
    await expect(api.handle(request("GET", `${SESSION}/message`))).resolves.toMatchObject({
      status: 503,
      body: { code: "runtime_unavailable" },
    });

    await api.handle(request("POST", RUNTIME, { intent: "continue" }));
    await scheduler.advance(MOCK_TIMING.startMs);
    await openReady(api);
    expect(((await api.handle(request("GET", `${SESSION}/message`))).body as MockMessage[]).length).toBe(2);
  });

  it("session-expiry: everything answers 401 after the mock sign-in dies, until the login entry is visited", async () => {
    const { api, scheduler } = setup("session-expiry");
    await openReady(api);
    const { done } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    await scheduler.advance(MOCK_TIMING.sessionExpiryMs);
    await settle();
    await expect(done).resolves.toBeUndefined();
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 401 });
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 401 });
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toMatchObject({ status: 401 });
    const deniedStream = await api.handle(request("GET", `${GATEWAY}/global/event`));
    expect(deniedStream.status).toBe(401);
    expect(deniedStream.stream).toBeUndefined();

    const start = request("GET", "/api/auth/oidc/start");
    start.query.set("next", "/workspace/ws_demo");
    await expect(api.handle(start)).resolves.toEqual({ status: 302, headers: { Location: "/workspace/ws_demo" } });
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200 });
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toMatchObject({ status: 200 });
  });

  it("gateway-down: drops the connection while the control plane keeps answering", async () => {
    const { api } = setup("gateway-down");
    await openReady(api);
    await expect(api.handle(request("GET", `${GATEWAY}/global/health`))).resolves.toEqual({ status: 0, headers: {}, hangup: true });
    await expect(api.handle(request("GET", `${GATEWAY}/global/event`))).resolves.toMatchObject({ hangup: true });
    await expect(api.handle(request("POST", `${SESSION}/prompt`, { parts: [{ type: "text", text: "x" }] }))).resolves.toMatchObject({ hangup: true });
  });

  it("billing and quota: the refusal bodies carry what the cards show", async () => {
    const billing = setup("billing").api;
    await expect(billing.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({
      status: 402,
      body: { code: "billing_rejected", billing: { status: "insufficient", balance: "0.00", since: expect.any(String), retainedUntil: expect.any(String) } },
    });
    await expect(billing.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 402 });

    const quota = setup("quota").api;
    await expect(quota.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({
      status: 429,
      body: { code: "quota_exceeded", quota: { limit: 2, active: [{ productSessionId: "ses_demo_1", name: "Agent 1" }, { productSessionId: "ses_demo_2", name: "Agent 2" }] } },
    });
  });

  it("does not forward to a session that has no sandbox", async () => {
    const { api } = setup("ok");
    await expect(api.handle(request("GET", `${SESSION}/message`))).resolves.toMatchObject({ status: 503, body: { code: "runtime_unavailable" } });
  });
});

describe("mock scenarios: switching while a page is open", () => {
  /** The dev server reads `?mock=` on every request, so a test can move one mock between scenarios. */
  function switchable(initial: MockScenario) {
    let scenario = initial;
    const scheduler = createManualScheduler();
    const api = createMockApi({ scenario: () => scenario, latencyMs: 0, now: scheduler.now, scheduler });
    return {
      api,
      scheduler,
      switchTo: (next: MockScenario) => {
        scenario = next;
      },
    };
  }

  it("starts the new story over: a session ready under another scenario is still recycled", async () => {
    const { api, scheduler, switchTo } = switchable("ok");
    await openReady(api);

    switchTo("sandbox-recycled");
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });
    await scheduler.advance(MOCK_TIMING.recycleMs);
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "cold" } });
  });

  it("cancels what the previous scenario had armed", async () => {
    const { api, scheduler, switchTo } = switchable("billing-midway");
    await openReady(api);

    switchTo("ok");
    await scheduler.advance(MOCK_TIMING.billingMidwayMs + MOCK_TIMING.recycleMs + MOCK_TIMING.sessionExpiryMs);
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });
  });

  it("signs in again and starts the expiry clock over", async () => {
    const { api, scheduler, switchTo } = switchable("session-expiry");
    await openReady(api);
    await scheduler.advance(MOCK_TIMING.sessionExpiryMs);
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 401 });

    switchTo("ok");
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200 });

    switchTo("session-expiry");
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200 });
    await scheduler.advance(MOCK_TIMING.sessionExpiryMs);
    await expect(api.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 401 });
  });

  it("ends the event streams the previous scenario opened", async () => {
    const { api, switchTo } = switchable("ok");
    await openReady(api);
    const { done } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();

    switchTo("gateway-down");
    await expect(api.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200 });
    await expect(done).resolves.toBeUndefined();
    await expect(api.handle(request("GET", `${GATEWAY}/global/event`))).resolves.toMatchObject({ hangup: true });
  });

  it("keeps a sandbox up across a switch, so the App finds its session again once the Gateway is back", async () => {
    const { api, switchTo } = switchable("ok");
    await openReady(api);

    switchTo("gateway-down");
    await expect(api.handle(request("GET", `${SESSION}/message`))).resolves.toMatchObject({ hangup: true });

    switchTo("ok");
    await expect(api.handle(request("GET", `${SESSION}/message`))).resolves.toMatchObject({ status: 200 });
  });

  it("tells a connected page how the turn ended when the switch cut it off", async () => {
    const { api, scheduler, switchTo } = switchable("ok");
    await openReady(api);
    const { events, done } = collect(await api.handle(request("GET", `${GATEWAY}/global/event`)));
    await settle();
    await api.handle(prompt("列出当前目录"));
    await scheduler.advance(2_000);
    await settle();
    expect(events.some((event) => event.type === "permission.asked")).toBe(true);

    switchTo("gateway-down");
    await api.handle(request("GET", RUNTIME));
    // The stream ends after it has said what happened; reading it to the end is what delivers that.
    await expect(done).resolves.toBeUndefined();

    // Nothing is left open: the question is closed, the message is marked, the session is idle.
    expect(events.slice(-4).map((event) => event.type)).toEqual(["permission.updated", "message.updated", "session.status", "session.idle"]);
    expect(events.at(-4)?.payload.response).toBe("rejected");
    expect(events.at(-3)?.payload.info.error).toMatchObject({ name: "MessageAbortedError" });
    expect(events.at(-2)?.payload.status).toEqual({ type: "idle" });
  });
});
