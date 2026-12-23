import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./http";
import {
  AgentRuntimeError,
  RUNTIME_READ_TIMEOUT_MS,
  classifyRuntimeError,
  controlPlaneRuntimeApi,
  isRuntimeRefusal,
  parseAgentBillingInfo,
  parseAgentQuotaInfo,
  parseAgentRuntimeInfo,
  runtimePath,
  toRuntimeError,
} from "./opencode-runtime";

const PATH = runtimePath("ws-1", "ses-1");

function ready(patch: Record<string, unknown> = {}) {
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

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("runtimePath", () => {
  it("encodes identifiers and lives under the session route", () => {
    expect(PATH).toBe("/api/workspaces/ws-1/agent-sessions/ses-1/runtime");
    expect(runtimePath("a/b", "c d")).toBe("/api/workspaces/a%2Fb/agent-sessions/c%20d/runtime");
  });
});

describe("parseAgentRuntimeInfo", () => {
  it("accepts a ready runtime and preserves degraded: true only when set (U54)", () => {
    const parsedNormal = parseAgentRuntimeInfo(ready(), PATH);
    expect(parsedNormal).toEqual(ready());
    expect("degraded" in parsedNormal).toBe(false);

    expect(parseAgentRuntimeInfo(ready({ degraded: false }), PATH)).toEqual(ready());
    expect(parseAgentRuntimeInfo(ready({ degraded: true }), PATH)).toEqual(ready({ degraded: true }));
  });

  it("treats a response without a known state as a contract break", () => {
    expect(() => parseAgentRuntimeInfo({ state: "paused" }, PATH)).toThrow(AgentRuntimeError);
    expect(() => parseAgentRuntimeInfo(null, PATH)).toThrow(/Unexpected runtime response/);
  });

  it("refuses a gateway outside the origin", () => {
    expect(() => parseAgentRuntimeInfo(ready({ gatewayBaseUrl: "http://10.0.0.5:4096" }), PATH)).toThrow(
      /non-same-origin gateway/,
    );
    // The browser reads a backslash as a slash, so this is another origin too.
    expect(() => parseAgentRuntimeInfo(ready({ gatewayBaseUrl: "/\\10.0.0.5:4096" }), PATH)).toThrow(/non-same-origin gateway/);
  });
});

describe("classifyRuntimeError", () => {
  it("maps the statuses named in the contract", () => {
    const byStatus = (status: number) => classifyRuntimeError(new ApiError(status, "x"));
    expect(byStatus(429)).toBe("quota_exceeded");
    expect(byStatus(402)).toBe("billing_rejected");
    expect(byStatus(403)).toBe("forbidden");
    expect(byStatus(401)).toBe("unauthorized");
    expect(byStatus(404)).toBe("not_found");
    expect(byStatus(501)).toBe("not_found");
    expect(byStatus(500)).toBe("failed");
  });

  it("prefers the machine-readable code the server sends", () => {
    expect(classifyRuntimeError(new ApiError(403, "x", { code: "billing_rejected" }))).toBe("billing_rejected");
    expect(classifyRuntimeError(new ApiError(400, "x", { code: "quota_exceeded" }))).toBe("quota_exceeded");
  });

  it("treats a network failure or a timeout as such", () => {
    expect(classifyRuntimeError(new TypeError("Failed to fetch"))).toBe("failed");
    expect(classifyRuntimeError(new DOMException("Timeout", "TimeoutError"))).toBe("timeout");
  });
});

describe("controlPlaneRuntimeApi", () => {
  it("posts the intent and polls until the runtime is ready", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(json(202, ready({ state: "starting", opencodeSessionId: null, progress: "creating" })))
      .mockResolvedValueOnce(json(200, ready({ state: "restoring", opencodeSessionId: null })))
      .mockResolvedValueOnce(json(200, ready()));
    vi.stubGlobal("fetch", fetchMock);
    const onProgress = vi.fn();

    const pending = controlPlaneRuntimeApi.open("ws-1", "ses-1", { onProgress });
    await vi.advanceTimersByTimeAsync(0);
    await vi.runAllTimersAsync();
    const info = await pending;

    expect(info).toEqual(ready());
    expect(onProgress).toHaveBeenCalledTimes(2);
    expect(onProgress.mock.calls[0][0]).toMatchObject({ state: "starting", progress: "creating" });
    expect(onProgress.mock.calls[1][0]).toMatchObject({ state: "restoring" });

    const [[postPath, postInit], [firstGetPath], [secondGetPath]] = fetchMock.mock.calls;
    expect([postPath, postInit.method, JSON.parse(String(postInit.body))]).toEqual([PATH, "POST", { intent: "open" }]);
    expect([firstGetPath, secondGetPath]).toEqual([PATH, PATH]);
  });

  it("gives up with a timeout when the control plane never stops preparing", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(json(202, ready({ state: "starting", opencodeSessionId: null })))),
    );

    const pending = controlPlaneRuntimeApi.open("ws-1", "ses-1");
    const settled = pending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    await vi.runAllTimersAsync();

    const error = (await settled) as AgentRuntimeError;
    expect(error).toMatchObject({ name: "AgentRuntimeError", code: "timeout", status: 0, path: PATH });
    // Ninety seconds of polling, one request every 1.5 seconds, and not one more.
    expect(fetch).toHaveBeenCalledTimes(1 + 60);
  });

  it("does not poll once the control plane answers directly", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, ready({ state: "cold", opencodeSessionId: null })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(controlPlaneRuntimeApi.open("ws-1", "ses-1")).resolves.toMatchObject({ state: "cold" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks to continue with the other intent", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, ready()));
    vi.stubGlobal("fetch", fetchMock);

    await controlPlaneRuntimeApi.continue("ws-1", "ses-1");
    expect(JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body))).toEqual({ intent: "continue" });
  });

  it("reports a quota refusal", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      json(429, { error: "at most 2 concurrent sandboxes", code: "quota_exceeded" }),
    ));

    await expect(controlPlaneRuntimeApi.open("ws-1", "ses-1")).rejects.toMatchObject({
      name: "AgentRuntimeError",
      code: "quota_exceeded",
      status: 429,
      path: PATH,
    });
  });

  it("reports an endpoint that is not deployed", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 })));

    await expect(controlPlaneRuntimeApi.open("ws-1", "ses-1")).rejects.toMatchObject({ code: "not_found" });
  });

  it("reports a malformed success response instead of mounting nothing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(200, { hello: "world" })));

    await expect(controlPlaneRuntimeApi.open("ws-1", "ses-1")).rejects.toMatchObject({ code: "failed" });
  });
});

describe("controlPlaneRuntimeApi.get", () => {
  it("reads the runtime with a plain GET and nothing else", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, ready()));
    vi.stubGlobal("fetch", fetchMock);

    await expect(controlPlaneRuntimeApi.get("ws-1", "ses-1")).resolves.toEqual(ready());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(PATH);
    expect(fetchMock.mock.calls[0][1].method ?? "GET").toBe("GET");
  });

  it("appends ?verify=1 when verify is requested", async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, ready()));
    vi.stubGlobal("fetch", fetchMock);

    await expect(controlPlaneRuntimeApi.get("ws-1", "ses-1", { verify: true })).resolves.toEqual(ready());
    expect(fetchMock).toHaveBeenCalledWith(
      `${PATH}?verify=1`,
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("turns any failure into an AgentRuntimeError, with the details the refusal carried", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("Bad Gateway", { status: 502 })));
    await expect(controlPlaneRuntimeApi.get("ws-1", "ses-1")).rejects.toMatchObject({ name: "AgentRuntimeError", code: "failed", status: 502, path: PATH });
  });

  it("gives up on a read the control plane never answers, as a transport problem and not a decision", async () => {
    vi.useFakeTimers();
    // A request that only ends when its signal is aborted, like a connection that stalls.
    vi.stubGlobal(
      "fetch",
      vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })),
    );

    const settled = controlPlaneRuntimeApi.get("ws-1", "ses-1").catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(RUNTIME_READ_TIMEOUT_MS - 1);
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const error = (await settled) as AgentRuntimeError;
    expect(error).toMatchObject({ name: "AgentRuntimeError", code: "timeout", status: 0, path: PATH });
    expect(isRuntimeRefusal(error.code)).toBe(false);
  });
});

describe("Billing and quota details", () => {
  const billing = {
    status: "suspended",
    reason: "overdue",
    balance: "-12.40",
    currency: "CNY",
    since: "2026-11-30T10:00:00.000Z",
    retainedUntil: "2026-12-28T10:00:00.000Z",
    rechargeUrl: "/billing",
  };

  it("keeps a well-formed billing block and drops what is not usable", () => {
    expect(parseAgentBillingInfo(billing)).toEqual(billing);
    expect(
      parseAgentBillingInfo({ ...billing, rechargeUrl: "javascript:alert(1)", since: "yesterday", retainedUntil: 42 }),
    ).toEqual({ ...billing, rechargeUrl: null, since: null, retainedUntil: null });
    expect(parseAgentBillingInfo({ ...billing, rechargeUrl: "//evil.example/x" })).toMatchObject({ rechargeUrl: null });
    expect(parseAgentBillingInfo({ ...billing, rechargeUrl: "https://billing.innoscale.cn/top-up" })).toMatchObject({
      rechargeUrl: "https://billing.innoscale.cn/top-up",
    });
  });

  it("treats a block without a known status as Billing saying nothing", () => {
    expect(parseAgentBillingInfo(null)).toBeNull();
    expect(parseAgentBillingInfo({ status: "fine" })).toBeNull();
    expect(parseAgentBillingInfo({ status: "ok", balance: "9.00" })).toBeNull();
  });

  it("rides on the runtime response, or stays absent", () => {
    expect(parseAgentRuntimeInfo(ready({ billing }), PATH).billing).toEqual(billing);
    expect(parseAgentRuntimeInfo(ready({ billing: "nonsense" }), PATH).billing).toBeNull();
    expect(parseAgentRuntimeInfo(ready(), PATH).billing).toBeNull();
  });

  it("keeps who holds the sandboxes from a quota refusal", () => {
    expect(
      parseAgentQuotaInfo({ limit: 2, active: [{ productSessionId: "ses-a", name: "Agent 1" }, { name: "no id" }] }),
    ).toEqual({ limit: 2, active: [{ productSessionId: "ses-a", name: "Agent 1" }] });
    expect(parseAgentQuotaInfo({ limit: 2 })).toBeNull();
    expect(parseAgentQuotaInfo(null)).toBeNull();
  });

  it("attaches the details to the refusal the control plane sent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(402, { error: "suspended", code: "billing_rejected", billing })),
    );
    await expect(controlPlaneRuntimeApi.get("ws-1", "ses-1")).rejects.toMatchObject({ code: "billing_rejected", status: 402, billing });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(json(429, {
        error: "quota",
        code: "quota_exceeded",
        quota: { limit: 2, active: [{ productSessionId: "ses-a", name: "Agent 1" }] },
      })),
    );
    await expect(controlPlaneRuntimeApi.get("ws-1", "ses-1")).rejects.toMatchObject({ code: "quota_exceeded", quota: { limit: 2 } });
  });

  it("normalizes a plain ApiError into an AgentRuntimeError", () => {
    const error = toRuntimeError(new ApiError(402, "x", { code: "billing_rejected", body: { billing } }), PATH);
    expect(error).toBeInstanceOf(AgentRuntimeError);
    expect(error).toMatchObject({ code: "billing_rejected", status: 402, billing });
    expect(toRuntimeError(error, PATH)).toBe(error);
    expect(toRuntimeError(new TypeError("Failed to fetch"), PATH)).toMatchObject({ code: "failed", status: 0, billing: null });
  });

  it("keeps a broker code the runtime UI has no card for in the detail", () => {
    const error = toRuntimeError(
      new ApiError(409, "The sandbox was kept because its checkpoint failed.", {
        code: "sandbox_checkpoint_failed",
        body: { error: "The sandbox was kept because its checkpoint failed.", code: "sandbox_checkpoint_failed" },
      }),
      PATH,
    );
    expect(error).toMatchObject({
      code: "failed",
      status: 409,
      message: "sandbox_checkpoint_failed: The sandbox was kept because its checkpoint failed.",
    });
  });

  it("separates decisions from transport problems", () => {
    expect(isRuntimeRefusal("billing_rejected")).toBe(true);
    expect(isRuntimeRefusal("unauthorized")).toBe(true);
    expect(isRuntimeRefusal("quota_exceeded")).toBe(true);
    expect(isRuntimeRefusal("forbidden")).toBe(true);
    expect(isRuntimeRefusal("failed")).toBe(false);
    expect(isRuntimeRefusal("timeout")).toBe(false);
    expect(isRuntimeRefusal("not_found")).toBe(false);
    expect(isRuntimeRefusal("sandbox_capacity")).toBe(false);
    expect(isRuntimeRefusal("sandbox_circuit_open")).toBe(false);
    expect(isRuntimeRefusal("sandbox_disabled")).toBe(false);
  });

  it("U13: preserves platform refusal codes on 503 responses without misclassifying as user refusal", () => {
    for (const code of ["sandbox_capacity", "sandbox_circuit_open", "sandbox_disabled"] as const) {
      expect(classifyRuntimeError(new ApiError(503, "platform busy", { code }))).toBe(code);
      expect(isRuntimeRefusal(code)).toBe(false);
    }
  });
});
