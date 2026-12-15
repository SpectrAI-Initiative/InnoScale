import { describe, expect, it } from "vitest";
import { parseOpenCodeAppManifest } from "@/features/agent-runtime/opencode/manifest";
import { MOCK_RUNTIME_PIN } from "./mock/fixtures";
import { createMockApi, parseMockScenario } from "./mock/handler";
import type { MockAppFormat, MockRequest, MockScenario } from "./mock/handler";

const SESSIONS = "/api/workspaces/ws_demo/agent-sessions";
const RUNTIME = `${SESSIONS}/ses_demo_1/runtime`;

function request(method: string, path: string, body?: unknown): MockRequest {
  return { method, path, query: new URLSearchParams(), body: body ?? null };
}

function api(scenario: MockScenario, now = () => 10_000, appFormat: MockAppFormat = "iframe") {
  return createMockApi({ scenario, latencyMs: 0, now, appFormat });
}

describe("parseMockScenario", () => {
  it("falls back to the working scenario", () => {
    expect(parseMockScenario("quota")).toBe("quota");
    expect(parseMockScenario("something else")).toBe("ok");
    expect(parseMockScenario(undefined)).toBe("ok");
  });
});

describe("mock control plane: sign-in", () => {
  it("keeps a signed-in user and brings back a signed-out one through the OIDC entry", async () => {
    const mock = api("ok");
    await expect(mock.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200 });
    await mock.handle(request("POST", "/api/auth/logout"));
    await expect(mock.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 401 });

    const start = request("GET", "/api/auth/oidc/start");
    start.query.set("next", "/workspace/ws_demo");
    // A logout ended Keycloak's SSO session too, so the entry shows the login form.
    const form = await mock.handle(start);
    expect(form.status).toBe(200);
    expect(form.headers["Content-Type"]).toContain("text/html");
    // A GET form sends its fields as the query and drops whatever its action URL carried.
    const html = String(form.body);
    expect(html).toContain('<form method="get" action="/api/auth/oidc/start">');
    const fields = [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)" \/>/g)].map((match) => [match[1], match[2]]);
    start.query = new URLSearchParams(fields);
    expect(start.query.toString()).toBe("login=1&next=%2Fworkspace%2Fws_demo");
    await expect(mock.handle(start)).resolves.toEqual({ status: 302, headers: { Location: "/workspace/ws_demo" } });
    await expect(mock.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200 });
  });

  it("lands on the workspace list when no destination was asked for or it would leave the origin", async () => {
    const bare = await api("ok").handle(request("GET", "/api/auth/oidc/start"));
    expect(bare).toEqual({ status: 302, headers: { Location: "/" } });
    const evil = request("GET", "/api/auth/oidc/start");
    evil.query.set("next", "//evil.example/");
    await expect(api("ok").handle(evil)).resolves.toEqual({ status: 302, headers: { Location: "/" } });
    // The browser reads a backslash as a slash, so this is another origin too.
    evil.query.set("next", "/\\evil.example/");
    await expect(api("ok").handle(evil)).resolves.toEqual({ status: 302, headers: { Location: "/" } });
    // Control characters would break the redirect header the mock writes; the real proxy refuses them too.
    evil.query.set("next", "/workspace/ws_demo\r\nSet-Cookie: x=1");
    await expect(api("ok").handle(evil)).resolves.toEqual({ status: 302, headers: { Location: "/" } });
  });

  it("answers a URL with a broken escape like any other one, instead of throwing", async () => {
    const mock = api("ok");
    // In the dev server an exception here is an unhandled rejection, which ends the process.
    // An unknown workspace simply has no sessions; a session without a sandbox and an unknown pin are refused as usual.
    await expect(mock.handle(request("GET", "/api/workspaces/%ZZ/agent-sessions"))).resolves.toMatchObject({ status: 200 });
    await expect(mock.handle(request("GET", "/api/opencode/session/%ZZ/message"))).resolves.toMatchObject({ status: 503 });
    await expect(mock.handle(request("GET", "/opencode-app/%ZZ/manifest.json"))).resolves.toMatchObject({ status: 404 });
  });
});

describe("mock control plane: session index", () => {
  it("lists, creates, renames and deletes sessions like the COS-backed handlers", async () => {
    const mock = api("ok");
    await expect(mock.handle(request("GET", SESSIONS))).resolves.toMatchObject({ status: 200, body: { activeSessionId: "ses_demo_3" } });

    const created = await mock.handle(request("POST", SESSIONS));
    expect(created.status).toBe(201);
    const newId = (created.body as { session: { id: string } }).session.id;
    expect((created.body as { session: { name: string } }).session.name).toBe("Agent 4");

    const renamed = await mock.handle(request("PATCH", `${SESSIONS}/${newId}`, { name: "Renamed" }));
    expect((renamed.body as { sessions: Array<{ id: string; name: string }> }).sessions.find((s) => s.id === newId)?.name).toBe("Renamed");

    await expect(mock.handle(request("DELETE", `${SESSIONS}/${newId}`))).resolves.toMatchObject({ status: 200 });
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_1`))).resolves.toMatchObject({ status: 200 });
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_2`))).resolves.toMatchObject({ status: 200 });
    // Only ses_demo_3 is left: the server keeps at least one session.
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_3`))).resolves.toMatchObject({ status: 400 });
  });

  it("answers 404 for an API it does not mock", async () => {
    const response = await api("ok").handle(request("GET", "/api/nope"));
    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({ error: "Mock API has no handler for GET /api/nope" });
  });
});

describe("mock control plane: Agent runtime scenarios", () => {
  it("ok: the session is ready on its pin", async () => {
    await expect(api("ok").handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({
      status: 200,
      body: { state: "ready", runtimePin: MOCK_RUNTIME_PIN, opencodeSessionId: "oc_ses_demo_1", gatewayBaseUrl: "/api/opencode" },
    });
  });

  it("cold: opening does not start a sandbox; continuing does and restores it", async () => {
    let now = 10_000;
    const mock = api("cold", () => now);

    await expect(mock.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({
      status: 200,
      body: { state: "cold", opencodeSessionId: null },
    });

    await expect(mock.handle(request("POST", RUNTIME, { intent: "continue" }))).resolves.toMatchObject({ status: 202, body: { state: "starting" } });
    now += 1_000;
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "restoring" } });
    now += 5_000;
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });
    // A recycled sandbox stays gone: opening is cold again only for sessions that were never continued.
    await expect(mock.handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject({ body: { state: "ready" } });
  });

  it.each([
    ["quota", 429, "quota_exceeded"],
    ["billing", 402, "billing_rejected"],
    ["forbidden", 403, "forbidden"],
    ["failed", 500, undefined],
    ["unavailable", 404, undefined],
  ] as const)("%s: answers %i", async (scenario, status, code) => {
    const expected = { status, body: code ? { code } : { error: expect.any(String) } };
    await expect(api(scenario).handle(request("POST", RUNTIME, { intent: "open" }))).resolves.toMatchObject(expected);
  });

  it("pin-mismatch: the runtime runs a pin whose App build reports another pin", async () => {
    const response = await api("pin-mismatch").handle(request("POST", RUNTIME, { intent: "open" }));
    expect(response.body).toMatchObject({ state: "ready", runtimePin: "mock-v2" });

    const manifest = await api("pin-mismatch").handle(request("GET", "/opencode-app/mock-v2/manifest.json"));
    expect(manifest.body).toMatchObject({ pinId: "mock-v2", entry: { format: "iframe" } });
  });

  it("app-missing: the runtime runs a pin that has no App build yet", async () => {
    const mock = api("app-missing");
    const opened = await mock.handle(request("POST", RUNTIME, { intent: "open" }));
    expect(opened.body).toMatchObject({ state: "ready", runtimePin: "unpublished-pin" });
    await expect(mock.handle(request("GET", "/opencode-app/unpublished-pin/manifest.json"))).resolves.toMatchObject({ status: 404 });
  });

  it("runtime config always reports opencode after I7", async () => {
    await expect(api("ok").handle(request("GET", "/api/agent-runtime/config"))).resolves.toMatchObject({
      status: 200,
      body: { agentRuntime: "opencode", activePin: MOCK_RUNTIME_PIN },
    });
  });

  it("describes the stand-in App for each embedding format, and only for known pins", async () => {
    const page = await api("ok").handle(request("GET", `/opencode-app/${MOCK_RUNTIME_PIN}/manifest.json`));
    const module = await api("ok", undefined, "module").handle(request("GET", `/opencode-app/${MOCK_RUNTIME_PIN}/manifest.json`));
    // The stylesheet is named at the top level, where the shell's loader reads it.
    expect(module.body).toMatchObject({ pinId: MOCK_RUNTIME_PIN, entry: { format: "module", url: "embed.js" }, css: ["embed.css"] });

    // Both are in the shape the shell loads, whichever format a browser asks for.
    for (const { body } of [page, module]) {
      expect(() =>
        parseOpenCodeAppManifest(body, MOCK_RUNTIME_PIN, `http://localhost/opencode-app/${MOCK_RUNTIME_PIN}/manifest.json`),
      ).not.toThrow();
    }
    await expect(api("ok").handle(request("GET", "/opencode-app/v9.9.9/manifest.json"))).resolves.toMatchObject({ status: 404 });
  });

  it("accepts telemetry batches at POST /api/telemetry/events", async () => {
    await expect(
      api("ok").handle(request("POST", "/api/telemetry/events", { events: [{ eventId: "ui_1" }, { eventId: "ui_2" }] })),
    ).resolves.toMatchObject({ status: 202, body: { accepted: 2 } });
  });
});
