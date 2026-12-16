import { describe, expect, it } from "vitest";
import { AgentRuntimeError, type AgentRuntimeInfo } from "@/api/opencode-runtime";
import { OpenCodeAppError } from "./opencode/manifest";
import type { LoadedOpenCodeApp } from "./opencode/load-opencode-app";
import {
  agentRuntimeReducer,
  initialAgentRuntimeState,
  isRuntimeBusy,
  isOpenCodePinMismatch,
  isRuntimeMounted,
  type AgentRuntimeState,
} from "./runtime-reducer";

const T0 = 1_000;

function info(patch: Partial<AgentRuntimeInfo> = {}): AgentRuntimeInfo {
  return {
    productSessionId: "ses-1",
    opencodeSessionId: "oc_ses-1",
    runtimePin: "v2.4.2",
    gatewayBaseUrl: "/api/opencode",
    state: "ready",
    progress: null,
    error: null,
    billing: null,
    ...patch,
  };
}

function appOf(pinId: string): LoadedOpenCodeApp {
  return { format: "module", pinId, version: null, app: { pinId, mount: () => () => {} } };
}

describe("agentRuntimeReducer", () => {
  it("starts by resolving", () => {
    expect(agentRuntimeReducer(initialAgentRuntimeState, { type: "open", now: T0 })).toMatchObject({
      status: "resolving",
      info: null,
      app: null,
      busySince: T0,
    });
  });

  it("tracks preparation progress with the control plane's text", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "open", now: T0 });
    state = agentRuntimeReducer(state, { type: "progress", info: info({ state: "starting", progress: "creating" }) });
    expect(state).toMatchObject({ status: "starting", progress: "creating", busySince: T0 });
    state = agentRuntimeReducer(state, { type: "progress", info: info({ state: "restoring" }) });
    expect(state).toMatchObject({ status: "restoring", busySince: T0 });
  });

  it("is ready once the runtime is", () => {
    const state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    expect(state).toMatchObject({ status: "ready", busySince: null });
    expect(state.info?.opencodeSessionId).toBe("oc_ses-1");
  });

  it("treats a ready runtime without a pin or session id as a contract break", () => {
    expect(agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info({ runtimePin: null }) }))
      .toMatchObject({ status: "failed", detail: /without a pin/ });
    expect(agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info({ opencodeSessionId: null }) }))
      .toMatchObject({ status: "failed", detail: /without an OpenCode session id/ });
  });

  it("shows a cold session as such and keeps its mapping", () => {
    const state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info({ state: "cold", opencodeSessionId: null }) });
    expect(state.status).toBe("cold");
    expect(state.info?.productSessionId).toBe("ses-1");
  });

  it("carries the control plane's reason for a failed runtime", () => {
    const state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info({ state: "failed", error: "no capacity" }) });
    expect(state).toMatchObject({ status: "failed", detail: "no capacity" });
  });

  it.each([
    ["quota_exceeded", "quota_exceeded"],
    ["billing_rejected", "billing_rejected"],
    ["forbidden", "forbidden"],
    ["unauthorized", "unauthorized"],
    ["not_found", "unavailable"],
    ["timeout", "timeout"],
    ["sandbox_capacity", "failed"],
    ["sandbox_circuit_open", "failed"],
    ["sandbox_disabled", "failed"],
    ["failed", "failed"],
  ] as const)("maps a %s refusal to the %s status", (code, status) => {
    const state = agentRuntimeReducer(initialAgentRuntimeState, {
      type: "rejected",
      error: new AgentRuntimeError(code, "x"),
    });
    expect(state).toMatchObject({ status, code, detail: "x" });
  });

  it("ignores a cancelled request", () => {
    const before = agentRuntimeReducer(initialAgentRuntimeState, { type: "open", now: T0 });
    const after = agentRuntimeReducer(before, { type: "rejected", error: new DOMException("Aborted", "AbortError") });
    expect(after).toBe(before);
  });

  it("loads the App after the runtime is ready", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    state = agentRuntimeReducer(state, { type: "app_loading" });
    expect(state.status).toBe("app_loading");
    state = agentRuntimeReducer(state, { type: "app_loaded", app: appOf("v2.4.2") });
    expect(state).toMatchObject({ status: "ready", app: { pinId: "v2.4.2" }, appPin: "v2.4.2" });
    expect(isOpenCodePinMismatch(state)).toBe(false);
  });

  it("flags an App whose pin differs from the runtime pin", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    state = agentRuntimeReducer(state, { type: "app_loaded", app: appOf("v2.3.0") });
    expect(isOpenCodePinMismatch(state)).toBe(true);
  });

  it("keeps the code that explains a missing or failed App build", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    state = agentRuntimeReducer(state, { type: "app_failed", error: new OpenCodeAppError("not_found", "no build") });
    expect(state).toMatchObject({ status: "app_error", code: "not_found", detail: "no build" });
    state = agentRuntimeReducer(state, { type: "app_failed", error: new TypeError("import failed") });
    expect(state).toMatchObject({ status: "app_error", code: "load_failed" });
  });

  it("names a mismatched App by the pin it reported, not by the pin it was announced under", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    state = agentRuntimeReducer(state, { type: "app_loading" });
    state = agentRuntimeReducer(
      state,
      { type: "app_failed", error: new OpenCodeAppError("pin_mismatch", "reports pin v2.3.0", { appPin: "v2.3.0" }) },
    );
    expect(state).toMatchObject({ status: "app_error", code: "pin_mismatch", app: null, appPin: "v2.3.0" });
  });

  it("restarts cleanly when the user continues a cold session", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info({ state: "cold", opencodeSessionId: null }) });
    state = agentRuntimeReducer(state, { type: "continue", now: T0 + 5 });
    expect(state).toMatchObject({ status: "starting", info: null, busySince: T0 + 5 });
  });

  it("restores the host when the user continues an interrupted cold session", () => {
    let state = agentRuntimeReducer(mountedApp(), { type: "runtime_changed", info: info({ state: "cold", opencodeSessionId: null }) });
    expect(state).toMatchObject({ status: "cold", interrupted: true });
    state = agentRuntimeReducer(state, { type: "continue", now: T0 + 5 });
    expect(state).toMatchObject({ status: "restoring", info: null, busySince: T0 + 5, interrupted: true });
  });

  function mountedApp(): AgentRuntimeState {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "settled", info: info() });
    state = agentRuntimeReducer(state, { type: "app_loaded", app: appOf("v2.4.2") });
    return state;
  }

  it("keeps the mounted App when a check confirms the runtime is still ready", () => {
    const state = agentRuntimeReducer(mountedApp(), { type: "runtime_changed", info: info() });
    expect(state).toMatchObject({ status: "ready", interrupted: false, app: { pinId: "v2.4.2" } });
  });

  it("takes the App down when a check finds the sandbox recycled, and says it was interrupted", () => {
    const state = agentRuntimeReducer(mountedApp(), { type: "runtime_changed", info: info({ state: "cold", opencodeSessionId: null }) });
    expect(state).toMatchObject({ status: "cold", app: null, interrupted: true, online: true });
  });

  it("does not call the first cold open an interruption", () => {
    const state = agentRuntimeReducer(initialAgentRuntimeState, { type: "runtime_changed", info: info({ state: "cold", opencodeSessionId: null }) });
    expect(state).toMatchObject({ status: "cold", interrupted: false });
  });

  it("marks a refusal that cuts off a mounted App as an interruption and keeps Billing's details", () => {
    const billing = { status: "suspended", reason: "overdue", balance: "-12.40", currency: "CNY", since: null, retainedUntil: null, rechargeUrl: null } as const;
    const state = agentRuntimeReducer(mountedApp(), {
      type: "rejected",
      error: new AgentRuntimeError("billing_rejected", "x", 402, "/runtime", { billing }),
    });
    expect(state).toMatchObject({ status: "billing_rejected", interrupted: true, app: null, billing: { status: "suspended", balance: "-12.40" } });
  });

  it("does not take the App down for checks that cannot reach the control plane; it counts them", () => {
    let state = mountedApp();
    state = agentRuntimeReducer(state, { type: "runtime_check_failed" });
    state = agentRuntimeReducer(state, { type: "runtime_check_failed" });
    expect(state).toMatchObject({ status: "ready", unreachable: 2, app: { pinId: "v2.4.2" } });
    state = agentRuntimeReducer(state, { type: "runtime_changed", info: info() });
    expect(state.unreachable).toBe(0);
  });

  it("loads the build of the new pin when the runtime was upgraded under a mounted App", () => {
    const state = agentRuntimeReducer(mountedApp(), {
      type: "runtime_changed",
      info: info({ runtimePin: "v2.5.0", opencodeSessionId: "oc_ses-2" }),
    });
    expect(state).toMatchObject({ status: "ready", app: null, info: { runtimePin: "v2.5.0" }, interrupted: true });
  });

  it("counts unanswered App requests and clears the count on the first answered one", () => {
    let state = mountedApp();
    state = agentRuntimeReducer(state, { type: "gateway_signal", signal: "network" });
    state = agentRuntimeReducer(state, { type: "gateway_signal", signal: "network" });
    expect(state.gatewayFailures).toBe(2);
    state = agentRuntimeReducer(state, { type: "gateway_signal", signal: "ok" });
    expect(state.gatewayFailures).toBe(0);
  });

  it("remembers that the browser went offline across a restart of the runtime", () => {
    let state = agentRuntimeReducer(initialAgentRuntimeState, { type: "online", value: false });
    state = agentRuntimeReducer(state, { type: "open", now: T0 });
    expect(state.online).toBe(false);
  });
});

describe("isRuntimeBusy", () => {
  it("is busy only while the runtime is being resolved or prepared", () => {
    expect(isRuntimeBusy("resolving")).toBe(true);
    expect(isRuntimeBusy("starting")).toBe(true);
    expect(isRuntimeBusy("restoring")).toBe(true);
    expect(isRuntimeBusy("ready")).toBe(false);
    expect(isRuntimeBusy("app_loading")).toBe(false);
    expect(isRuntimeBusy("failed")).toBe(false);
  });
});

describe("isRuntimeMounted", () => {
  it("is true while the App is loaded, loading, or failed to load", () => {
    expect(isRuntimeMounted("ready")).toBe(true);
    expect(isRuntimeMounted("app_loading")).toBe(true);
    expect(isRuntimeMounted("app_error")).toBe(true);
    expect(isRuntimeMounted("cold")).toBe(false);
    expect(isRuntimeMounted("billing_rejected")).toBe(false);
  });
});

