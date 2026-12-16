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
});

describe("mock control plane: lifecycle controls for U33/U38/U44/U45/U56", () => {
  it("U38: a deleted session's runtime answers 403 forbidden, as the control plane does", async () => {
    const mock = api("ok");
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_1`))).resolves.toMatchObject({ status: 200 });
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 403, body: { code: "forbidden" } });
    await expect(mock.handle(request("POST", RUNTIME, { intent: "continue" }))).resolves.toMatchObject({
      status: 403,
      body: { code: "forbidden" },
    });
    await expect(mock.handle(request("GET", `${SESSIONS}/ses_unknown/runtime`))).resolves.toMatchObject({ status: 403 });
  });

  it("U33: force_cold recycles the sandbox under an open page; the runtime then reads cold", async () => {
    const mock = api("ok");
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ body: { state: "ready" } });
    await mock.handle(request("POST", "/api/mock/control", { action: "force_cold", sessionId: "ses_demo_1", reason: "idle_ttl" }));
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "cold", opencodeSessionId: null } });
    const state = await mock.handle(request("GET", "/api/mock/state"));
    expect((state.body as { running: string[] }).running).not.toContain("ses_demo_1");
  });

  it("U56: set_history_down makes the session list answer 503 until it is lifted", async () => {
    const mock = api("ok");
    await mock.handle(request("POST", "/api/mock/control", { action: "set_history_down", down: true }));
    await expect(mock.handle(request("GET", SESSIONS))).resolves.toMatchObject({ status: 503, body: { code: "history_unavailable" } });
    await mock.handle(request("POST", "/api/mock/control", { action: "set_history_down", down: false }));
    await expect(mock.handle(request("GET", SESSIONS))).resolves.toMatchObject({ status: 200 });
  });

  it("U45: another account signing in sees only its own sessions; switching back restores the demo list", async () => {
    const mock = api("ok");
    await mock.handle(request("PATCH", `${SESSIONS}/ses_demo_1`, { name: "A-SECRET-45" }));
    await mock.handle(request("POST", "/api/mock/control", { action: "set_user", id: "user_b" }));
    await expect(mock.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 200, body: { user: { id: "user_b" } } });
    const listed = await mock.handle(request("GET", SESSIONS));
    expect(JSON.stringify(listed.body)).not.toContain("A-SECRET-45");
    expect((listed.body as { sessions: Array<{ id: string }> }).sessions.map((item) => item.id)).toEqual(["ses_user_b_1"]);
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 403 });

    await mock.handle(request("POST", "/api/mock/control", { action: "set_user", id: "user_demo" }));
    const back = await mock.handle(request("GET", SESSIONS));
    expect(JSON.stringify(back.body)).toContain("A-SECRET-45");
  });

  it("U44: expire_session ends the app session; the silent SSO trip signs the user back in", async () => {
    const mock = api("ok");
    await mock.handle(request("POST", "/api/mock/control", { action: "expire_session" }));
    await expect(mock.handle(request("GET", "/api/auth/me"))).resolves.toMatchObject({ status: 401 });
    await expect(mock.handle(request("GET", SESSIONS))).resolves.toMatchObject({ status: 401 });

    const start = request("GET", "/api/auth/oidc/start");
    start.query.set("next", "/workspace/ws_demo");
    await expect(mock.handle(start)).resolves.toEqual({ status: 302, headers: { Location: "/workspace/ws_demo" } });
    await expect(mock.handle(request("GET", SESSIONS))).resolves.toMatchObject({ status: 200 });
  });

  it("U41/U43/U46/U47/U53/U55/U58: seed_sessions, workspace reset, suspend, exhaust_billing, set_skills, checkpoint fail 409, and credential rotation", async () => {
    const mock = api("ok");

    // U41: bulk seed 55 sessions
    await expect(mock.handle(request("POST", "/api/mock/control", { action: "seed_sessions", count: 55 }))).resolves.toMatchObject({
      status: 200,
      body: { ok: true, count: 55 },
    });
    const bulk = await mock.handle(request("GET", SESSIONS));
    expect((bulk.body as { sessions: unknown[] }).sessions).toHaveLength(55);

    // U55: checkpoint fail blocks delete with 409 sandbox_checkpoint_failed, keeping session intact
    await mock.handle(request("POST", "/api/mock/control", { action: "set_checkpoint_fail", fail: true }));
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_bulk_1`))).resolves.toMatchObject({
      status: 409,
      body: { code: "sandbox_checkpoint_failed" },
    });
    await mock.handle(request("POST", "/api/mock/control", { action: "set_checkpoint_fail", fail: false }));
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_bulk_1`))).resolves.toMatchObject({ status: 200 });

    // U53: configurable skills feed GET /api/skills
    const skill = { id: "sk_1", name: "Paper", slug: "paper", parameters: [], isEnabled: true };
    await mock.handle(request("POST", "/api/mock/control", { action: "set_skills", skills: [skill] }));
    await expect(mock.handle(request("GET", "/api/skills"))).resolves.toMatchObject({ status: 200, body: [skill] });

    // Reset restores clean workspace list and demo sessions (U43)
    await mock.handle(request("POST", "/api/workspaces", { name: "ws-extra", folderPath: "/tmp/extra" }));
    await mock.handle(request("POST", "/api/mock/control", { action: "reset" }));
    expect((await mock.handle(request("GET", "/api/workspaces"))).body).toHaveLength(1);
    expect((await mock.handle(request("GET", "/api/skills"))).body).toEqual([]);

    // U58: rotate_credentials updates sandboxId while keeping ready state & transcript
    await mock.handle(request("GET", RUNTIME));
    const rotated = await mock.handle(request("POST", "/api/mock/control", { action: "rotate_credentials", sessionId: "ses_demo_1" }));
    expect(rotated.status).toBe(200);
    expect((rotated.body as { newSandboxId: string; oldSandboxId: string }).newSandboxId).not.toBe(
      (rotated.body as { oldSandboxId: string }).oldSandboxId,
    );
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });

    // U46: suspend_session yields 402 suspended on runtime GET
    await mock.handle(request("POST", "/api/mock/control", { action: "suspend_session", sessionId: "ses_demo_1" }));
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 402, body: { code: "billing_rejected" } });
    await mock.handle(request("POST", RUNTIME, { intent: "continue" }));

    // U47: exhaust_billing blocks both gateway and runtime with 402 insufficient until cleared
    await mock.handle(request("POST", "/api/mock/control", { action: "exhaust_billing", exhausted: true }));
    await expect(mock.handle(request("GET", "/api/opencode/api/global/health"))).resolves.toMatchObject({ status: 402 });
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 402, body: { code: "billing_rejected" } });
    await mock.handle(request("POST", "/api/mock/control", { action: "exhaust_billing", exhausted: false }));
    await expect(mock.handle(request("GET", "/api/opencode/api/global/health"))).resolves.toMatchObject({ status: 200 });

    // U42: deleting a workspace releases its live sandboxes and drops its sessions while preserving ws_demo
    const ws2 = await mock.handle(request("POST", "/api/workspaces", { name: "ws-del-42", folderPath: "/tmp/ws-del-42" }));
    const ws2Id = (ws2.body as { id: string }).id;
    const ses2 = await mock.handle(request("POST", `/api/workspaces/${ws2Id}/agent-sessions`, { name: "S2" }));
    const sid2 = (ses2.body as { session: { id: string } }).session.id;
    await mock.handle(request("GET", `/api/workspaces/${ws2Id}/agent-sessions/${sid2}/runtime`));
    expect(((await mock.handle(request("GET", "/api/mock/state"))).body as { running: string[] }).running).toContain(sid2);

    await expect(mock.handle(request("DELETE", `/api/workspaces/${ws2Id}`))).resolves.toMatchObject({ status: 200 });
    const afterDel = await mock.handle(request("GET", "/api/mock/state"));
    expect((afterDel.body as { running: string[] }).running).not.toContain(sid2);
    expect(((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: Array<{ sessionId: string; status: string }> }).sandboxes.find((s) => s.sessionId === sid2)?.status).toBe("terminated");
    expect((await mock.handle(request("GET", SESSIONS))).body).toBeTruthy();
  });

  it("U54: set_degraded marks ready runtime responses as degraded: true without affecting cold states", async () => {
    const mock = api("ok");
    await mock.handle(request("POST", "/api/mock/control", { action: "set_degraded", sessionId: "ses_demo_1", degraded: true }));
    await expect(mock.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready", degraded: true } });

    await mock.handle(request("POST", "/api/mock/control", { action: "force_cold", sessionId: "ses_demo_1", reason: "idle_ttl" }));
    const coldRuntime = await mock.handle(request("GET", RUNTIME));
    expect(coldRuntime.body).toMatchObject({ state: "cold" });
    expect((coldRuntime.body as Record<string, unknown>).degraded).toBeUndefined();

    await mock.handle(request("POST", "/api/mock/control", { action: "set_degraded", sessionId: "ses_demo_1", degraded: false }));
    const mock2 = api("ok");
    await expect(mock2.handle(request("GET", RUNTIME))).resolves.toMatchObject({ status: 200, body: { state: "ready" } });
    expect(((await mock2.handle(request("GET", RUNTIME))).body as Record<string, unknown>).degraded).toBeUndefined();
  });

  it("U52: updates session model & agent on mock gateway, stamps prompt messages, and persists via PATCH", async () => {
    const mock = api("ok");
    await mock.handle(request("GET", RUNTIME));

    await expect(
      mock.handle(
        request("POST", "/api/opencode/api/session/oc_ses_demo_1/model", {
          model: { providerID: "innoscale", id: "deepseek-v4-pro" },
        }),
      ),
    ).resolves.toMatchObject({ status: 204 });
    await expect(
      mock.handle(request("POST", "/api/opencode/api/session/oc_ses_demo_1/agent", { agent: "plan" })),
    ).resolves.toMatchObject({ status: 204 });

    await expect(mock.handle(request("GET", "/api/opencode/session/oc_ses_demo_1"))).resolves.toMatchObject({
      status: 200,
      body: {
        id: "oc_ses_demo_1",
        model: { providerID: "innoscale", id: "deepseek-v4-pro" },
        agent: "plan",
      },
    });

    await expect(
      mock.handle(
        request("POST", "/api/opencode/api/session/oc_ses_demo_1/prompt", {
          parts: [{ type: "text", text: "TEST_U52" }],
        }),
      ),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        info: {
          modelID: "deepseek-v4-pro",
          providerID: "innoscale",
          agent: "plan",
          mode: "plan",
        },
      },
    });

    const patched = await mock.handle(
      request("PATCH", `${SESSIONS}/ses_demo_1`, {
        model: "innoscale/deepseek-v4-pro",
        agentMode: "plan",
      }),
    );
    expect(patched.status).toBe(200);
    expect(
      (patched.body as { sessions: Array<{ id: string; model?: string; agentMode?: string }> }).sessions.find(
        (s) => s.id === "ses_demo_1",
      ),
    ).toMatchObject({
      id: "ses_demo_1",
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });

    const listed = await mock.handle(request("GET", SESSIONS));
    expect(
      (listed.body as { sessions: Array<{ id: string; model?: string; agentMode?: string }> }).sessions.find(
        (s) => s.id === "ses_demo_1",
      ),
    ).toMatchObject({
      model: "innoscale/deepseek-v4-pro",
      agentMode: "plan",
    });

    await expect(mock.handle(request("PATCH", `${SESSIONS}/ses_demo_1`, {}))).resolves.toMatchObject({ status: 400 });
  });

  it("U10/U12/U13/U14: drift kill, cross-user sandbox ownership, platform refusals, and relay key rotation", async () => {
    const mock = api("ok");
    await mock.handle(request("POST", "/api/mock/control", { action: "reset", newSessionsCold: true, quotaPolicy: "dynamic", startMs: 0 }));

    // U13: 4 platform refusal modes keep ensureCount unchanged and emit no creating leak.
    await mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "open" }));
    for (const [mode, status, code] of [
      ["capacity", 503, "sandbox_capacity"],
      ["circuit_open", 503, "sandbox_circuit_open"],
      ["disabled", 503, "sandbox_disabled"],
      ["timeout", 504, "timeout"],
    ] as const) {
      await mock.handle(request("POST", "/api/mock/control", { action: "set_platform_refusal", mode }));
      await expect(mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }))).resolves.toMatchObject({
        status,
        body: { code },
      });
    }
    expect(((await mock.handle(request("GET", "/api/mock/state"))).body as { ensureCount: number }).ensureCount).toBe(0);
    await mock.handle(request("POST", "/api/mock/control", { action: "set_platform_refusal", mode: null }));

    // Start ses_demo_1 cleanly (ensureCount === 1).
    await mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }));
    await mock.handle(request("GET", `${SESSIONS}/ses_demo_1/runtime`));
    const beforeMe = await mock.handle(request("GET", "/api/sandbox/me"));
    const firstSbx = (beforeMe.body as { sandboxes: Array<{ sandboxId: string; credentialKeyId: string }> }).sandboxes[0];
    expect(firstSbx.credentialKeyId).toBe("rk_v1");

    // U12: another user cannot inspect, release, or continue User A's sandbox/session.
    await mock.handle(request("POST", "/api/mock/control", { action: "set_user", id: "usr_intruder" }));
    expect(((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: unknown[] }).sandboxes).toHaveLength(0);
    await expect(mock.handle(request("GET", `${SESSIONS}/ses_demo_1/runtime`))).resolves.toMatchObject({
      status: 403,
      body: { code: "forbidden" },
    });
    await expect(mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }))).resolves.toMatchObject({
      status: 403,
      body: { code: "forbidden" },
    });
    await expect(mock.handle(request("POST", "/api/sandbox/sessions/ses_demo_1/release", { force: true }))).resolves.toMatchObject({
      status: 404,
      body: { code: "sandbox_not_found" },
    });

    // Switch back to demo user: User A's sandbox remained bound untouched.
    await mock.handle(request("POST", "/api/mock/control", { action: "set_user", id: "user_demo" }));
    expect(((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: Array<{ status: string }> }).sandboxes[0].status).toBe("bound");

    // U10: kill_sandbox transitions to cold + provider_drift, then continue assigns a fresh sandboxId.
    const killed = await mock.handle(request("POST", "/api/mock/control", { action: "kill_sandbox", sessionId: "ses_demo_1" }));
    expect(killed.body).toMatchObject({ ok: true, oldSandboxId: firstSbx.sandboxId });
    await expect(mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "open" }))).resolves.toMatchObject({
      status: 200,
      body: { state: "cold" },
    });
    await mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }));
    await mock.handle(request("GET", `${SESSIONS}/ses_demo_1/runtime`));
    const afterDriftSbx = ((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: Array<{ sandboxId: string }> }).sandboxes[0];
    expect(afterDriftSbx.sandboxId).not.toBe(firstSbx.sandboxId);

    // U14: rotate_relay_key checkpoints & terminates live sandboxes and rotates credentialKeyId on recovery.
    const rotated = await mock.handle(request("POST", "/api/mock/control", { action: "rotate_relay_key" }));
    expect(rotated.body).toMatchObject({ ok: true, relayKeyGeneration: 2, credentialKeyId: "rk_v2", recycled: ["ses_demo_1"] });
    const afterRotateMe = ((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: Array<{ status: string; releaseReason: string; last_checkpoint_id: string }> }).sandboxes[0];
    expect(afterRotateMe).toMatchObject({ status: "terminated", releaseReason: "relay_key_rotated" });
    expect(afterRotateMe.last_checkpoint_id).toBeTruthy();

    await mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }));
    await mock.handle(request("GET", `${SESSIONS}/ses_demo_1/runtime`));
    const recoveredSbx = ((await mock.handle(request("GET", "/api/sandbox/me"))).body as { sandboxes: Array<{ sandboxId: string; credentialKeyId: string }> }).sandboxes[0];
    expect(recoveredSbx.sandboxId).not.toBe(afterDriftSbx.sandboxId);
    expect(recoveredSbx.credentialKeyId).toBe("rk_v2");
  });

  it("U51: PATCH persists cross-device draft without updating updatedAt and clears on empty string", async () => {
    const mock = api("ok", () => 99_999_999);
    const before = ((await mock.handle(request("GET", `${SESSIONS}/ses_demo_1`))).body as {
      session: { updatedAt?: string; draft?: string };
    }).session;

    const saved = await mock.handle(request("PATCH", `${SESSIONS}/ses_demo_1`, { draft: "cross-device draft" }));
    expect(saved.status).toBe(200);
    const afterSave = ((await mock.handle(request("GET", `${SESSIONS}/ses_demo_1`))).body as {
      session: { updatedAt?: string; draft?: string };
    }).session;
    expect(afterSave.draft).toBe("cross-device draft");
    expect(afterSave.updatedAt).toBe(before.updatedAt);

    const cleared = await mock.handle(request("PATCH", `${SESSIONS}/ses_demo_1`, { draft: "" }));
    expect(cleared.status).toBe(200);
    const afterClear = ((await mock.handle(request("GET", `${SESSIONS}/ses_demo_1`))).body as {
      session: { updatedAt?: string; draft?: string };
    }).session;
    expect(afterClear.draft).toBeUndefined();
    expect(afterClear.updatedAt).toBe(before.updatedAt);
  });

  it("U59: enforces AGS snapshot quota with LRU eviction -> degraded restore, session_closed purge, and 409 foreign-full block", async () => {
    let clock = 10_000;
    const mock = api("ok", () => ++clock);
    await mock.handle(
      request("POST", "/api/mock/control", { action: "reset", newSessionsCold: true, quotaPolicy: "dynamic", startMs: 0 }),
    );
    const quota = await mock.handle(
      request("POST", "/api/mock/control", { action: "set_snapshot_quota", enabled: true, limit: 2, clear: true }),
    );
    expect(quota.status).toBe(200);

    // Start & release ses_demo_1 (1/2) then ses_demo_2 (2/2)
    for (const sid of ["ses_demo_1", "ses_demo_2"]) {
      await mock.handle(request("POST", `${SESSIONS}/${sid}/runtime`, { intent: "continue" }));
      await mock.handle(request("GET", `${SESSIONS}/${sid}/runtime`));
      await expect(mock.handle(request("POST", `/api/sandbox/sessions/${sid}/release`, {}))).resolves.toMatchObject({ status: 200 });
    }
    let state = (await mock.handle(request("GET", "/api/mock/state"))).body as {
      snapshots: Array<{ sessionId: string | null; foreign: boolean }>;
      auditEvents: Array<{ type: string; sessionId: string; detail?: string }>;
      running: string[];
    };
    expect(state.snapshots.map((s) => s.sessionId)).toEqual(["ses_demo_1", "ses_demo_2"]);

    // Start & release ses_demo_3 -> evicts oldest (ses_demo_1), total stays 2, ses_demo_1 marked degraded
    await mock.handle(request("POST", `${SESSIONS}/ses_demo_3/runtime`, { intent: "continue" }));
    await mock.handle(request("GET", `${SESSIONS}/ses_demo_3/runtime`));
    await expect(mock.handle(request("POST", "/api/sandbox/sessions/ses_demo_3/release", {}))).resolves.toMatchObject({ status: 200 });

    state = (await mock.handle(request("GET", "/api/mock/state"))).body as typeof state;
    expect(state.snapshots.map((s) => s.sessionId)).toEqual(["ses_demo_2", "ses_demo_3"]);
    expect(state.auditEvents.some((e) => e.type === "snapshot_evicted_lru" && e.sessionId === "ses_demo_1")).toBe(true);

    // Reopen evicted ses_demo_1 -> ready with degraded: true
    await mock.handle(request("POST", `${SESSIONS}/ses_demo_1/runtime`, { intent: "continue" }));
    await expect(mock.handle(request("GET", `${SESSIONS}/ses_demo_1/runtime`))).resolves.toMatchObject({
      status: 200,
      body: { state: "ready", degraded: true },
    });

    // Delete cold ses_demo_2 -> skips creating a new snapshot AND purges its existing snapshot
    const createdBeforeDelete = state.auditEvents.filter((e) => e.type === "snapshot_created" && e.sessionId === "ses_demo_2").length;
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_2`))).resolves.toMatchObject({ status: 200 });
    state = (await mock.handle(request("GET", "/api/mock/state"))).body as typeof state;
    expect(state.snapshots.map((s) => s.sessionId)).toEqual(["ses_demo_3"]);
    expect(state.auditEvents.some((e) => e.type === "snapshot_purged" && e.sessionId === "ses_demo_2")).toBe(true);
    expect(state.auditEvents.filter((e) => e.type === "snapshot_created" && e.sessionId === "ses_demo_2")).toHaveLength(
      createdBeforeDelete,
    );

    // Deleting a workspace purges snapshots of cold/paused sessions under it without creating new snapshots
    const extraWs = await mock.handle(request("POST", "/api/workspaces", { name: "U59 WS", folderPath: "/tmp/u59-ws" }));
    const ws2Id = (extraWs.body as { id: string }).id;
    const extraSes = await mock.handle(request("POST", `/api/workspaces/${ws2Id}/agent-sessions`, { name: "WS2 S1" }));
    const ws2Sid = (extraSes.body as { session: { id: string } }).session.id;
    await mock.handle(request("POST", `/api/workspaces/${ws2Id}/agent-sessions/${ws2Sid}/runtime`, { intent: "continue" }));
    await mock.handle(request("GET", `/api/workspaces/${ws2Id}/agent-sessions/${ws2Sid}/runtime`));
    await mock.handle(request("POST", `/api/sandbox/sessions/${ws2Sid}/release`, {}));
    state = (await mock.handle(request("GET", "/api/mock/state"))).body as typeof state;
    expect(state.snapshots.some((s) => s.sessionId === ws2Sid)).toBe(true);
    await expect(mock.handle(request("DELETE", `/api/workspaces/${ws2Id}`))).resolves.toMatchObject({ status: 200 });
    state = (await mock.handle(request("GET", "/api/mock/state"))).body as typeof state;
    expect(state.snapshots.some((s) => s.sessionId === ws2Sid)).toBe(false);

    // Foreign snapshots fill the account cap -> release returns 409 sandbox_snapshot_quota_exceeded without destroying ses_demo_1
    await mock.handle(
      request("POST", "/api/mock/control", { action: "set_snapshot_quota", enabled: true, limit: 2, foreignCount: 2, clear: true }),
    );
    await expect(mock.handle(request("POST", "/api/sandbox/sessions/ses_demo_1/release", {}))).resolves.toMatchObject({
      status: 409,
      body: { code: "sandbox_snapshot_quota_exceeded" },
    });
    state = (await mock.handle(request("GET", "/api/mock/state"))).body as typeof state;
    expect(state.running).toContain("ses_demo_1");
    expect(state.snapshots).toHaveLength(2);
    expect(state.snapshots.every((s) => s.foreign)).toBe(true);

    // set_checkpoint_fail with code: sandbox_snapshot_quota_exceeded blocks DELETE with 409
    await mock.handle(
      request("POST", "/api/mock/control", { action: "set_checkpoint_fail", fail: true, code: "sandbox_snapshot_quota_exceeded" }),
    );
    await expect(mock.handle(request("DELETE", `${SESSIONS}/ses_demo_3`))).resolves.toMatchObject({
      status: 409,
      body: { code: "sandbox_snapshot_quota_exceeded" },
    });
  });
});
