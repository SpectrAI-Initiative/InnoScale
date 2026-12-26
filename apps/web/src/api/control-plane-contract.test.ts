import { afterEach, describe, expect, it, vi } from "vitest";
import { absoluteServerUrl, SESSION_HEADER } from "@/features/agent-runtime/opencode/server-connection";
// One file for both sides: the control plane's own tests answer with exactly these bodies.
import fixture from "../../../api/src/testing/fixtures/agent-runtime.json";
import {
  AgentRuntimeError,
  controlPlaneRuntimeApi,
  isRuntimeRefusal,
  parseAgentRuntimeInfo,
  runtimePath,
  toRuntimeError,
  type AgentRuntimeErrorCode,
} from "./opencode-runtime";
import { buildRuntimeConfig, mergeRuntimeConfig } from "./runtime-config";

const PATH = runtimePath("ws_example", "ses_example");
const refusals = fixture.refusals;

/** The control plane answering `body` with `status` to whatever the client asks next. */
function answered(status: number, body: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })),
    ),
  );
}

/** The client's failure, as the UI receives it. */
async function failureOf(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => null,
    (error: unknown) => error,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the control plane's answers, from the file both sides share", () => {
  it("config: what the frontend puts over its build-time values", () => {
    const merged = mergeRuntimeConfig(buildRuntimeConfig({}), fixture.config);
    expect(merged).toEqual({
      agentRuntime: "opencode",
      opencodeGatewayBaseUrl: "/api/opencode",
      opencodeAppBaseUrl: "/opencode-app",
      activePin: "2.4.3",
      source: "control-plane",
      warning: null,
    });
  });

  it("names the session header the App has to send, as the shell knows it", () => {
    expect(fixture.gateway.sessionHeader).toBe(SESSION_HEADER);
  });

  it("a cold session is shown as cold, with no runtime session under it", () => {
    expect(parseAgentRuntimeInfo(fixture.cold, PATH)).toEqual(fixture.cold);
  });

  it("a ready session carries the pin and the OpenCode session the App connects with", () => {
    const info = parseAgentRuntimeInfo(fixture.ready, PATH);
    expect(info).toEqual(fixture.ready);
    expect(info.state).toBe("ready");
    expect(info.opencodeSessionId).toBe("ses_runtime_example");
    expect(info.runtimePin).toBe(fixture.config.activePin);
    // Upstream 2.4.3 reads the Gateway's base as an absolute URL.
    expect(absoluteServerUrl(info.gatewayBaseUrl)).toBe(new URL("/api/opencode", document.baseURI).href);
  });

  it("parses optional L1 context-bridging fields without changing fixture defaults", () => {
    const info = parseAgentRuntimeInfo(
      {
        ...fixture.ready,
        runtimeStatus: "rebuilt",
        contextBridged: true,
        restoreNotes: ["l1_history_bridged"],
      },
      PATH,
    );
    expect(info.runtimeStatus).toBe("rebuilt");
    expect(info.contextBridged).toBe(true);
    expect(info.restoreNotes).toEqual(["l1_history_bridged"]);
  });

  describe("a refusal, read through the real client on `continue`", () => {
    // [answer in the fixture, code the UI gets, whether it is a decision about the session]
    const cases: Array<[keyof typeof refusals, AgentRuntimeErrorCode, boolean]> = [
      ["billing", "billing_rejected", true],
      ["quota", "quota_exceeded", true],
      ["forbidden", "forbidden", true],
      ["unauthorized", "unauthorized", true],
      ["historyUnavailable", "failed", false],
      ["runtimeUnavailable", "failed", false],
      ["sessionImportFailed", "failed", false],
    ];

    for (const [name, code, decision] of cases) {
      it(`${name}: ${code}${decision ? "" : ", which is no decision about the session"}`, async () => {
        const refusal = refusals[name];
        answered(refusal.status, refusal.body);

        const error = await failureOf(controlPlaneRuntimeApi.continue("ws_example", "ses_example"));

        expect(error).toBeInstanceOf(AgentRuntimeError);
        const failure = toRuntimeError(error, PATH);
        expect(failure.code).toBe(code);
        expect(failure.status).toBe(refusal.status);
        expect(isRuntimeRefusal(failure.code)).toBe(decision);
        expect(failure.path).toBe(PATH);
      });
    }

    it("Billing's 402 arrives with everything the card shows", async () => {
      const refusal = refusals.billing;
      answered(refusal.status, refusal.body);

      const error = await failureOf(controlPlaneRuntimeApi.continue("ws_example", "ses_example"));

      expect(toRuntimeError(error, PATH).billing).toEqual({
        status: "suspended",
        reason: "overdue",
        balance: "-12.40",
        currency: "CNY",
        since: "2026-12-01T07:40:00.000Z",
        retainedUntil: "2026-12-29T14:40:00.000Z",
        rechargeUrl: "/workspace/ws_example?view=settings",
      });
    });

    it("the sandbox limit's 429 arrives with the sessions that hold the sandboxes", async () => {
      const refusal = refusals.quota;
      answered(refusal.status, refusal.body);

      const error = await failureOf(controlPlaneRuntimeApi.continue("ws_example", "ses_example"));

      expect(toRuntimeError(error, PATH).quota).toEqual({
        limit: 2,
        active: [
          { productSessionId: "ses_running_1", name: "Agent 1" },
          { productSessionId: "ses_running_2", name: "Agent 2" },
        ],
      });
    });

    it("the same answers on a GET, which the mounted App's polling makes", async () => {
      for (const name of ["billing", "quota", "forbidden", "unauthorized"] as const) {
        const refusal = refusals[name];
        answered(refusal.status, refusal.body);

        const error = await failureOf(controlPlaneRuntimeApi.get("ws_example", "ses_example"));

        expect(toRuntimeError(error, PATH).status, name).toBe(refusal.status);
      }
    });
  });
});
