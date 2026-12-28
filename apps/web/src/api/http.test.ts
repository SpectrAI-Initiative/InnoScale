import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiRequest, readApiResponse } from "./http";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("apiRequest", () => {
  it("sends cookies and a JSON body, and returns the parsed response", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(apiRequest<{ ok: boolean }>("/api/thing", { method: "POST", body: { a: 1 } })).resolves.toEqual({ ok: true });
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/thing");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(init.body).toBe(JSON.stringify({ a: 1 }));
  });

  it("does not send a content-type without a body", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);
    await apiRequest("/api/thing");
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].headers).toBeUndefined();
  });

  it("turns an error response into ApiError with the server message and code", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      jsonResponse(429, { error: "Sandbox quota exceeded", code: "quota_exceeded" }),
    ));

    const error = await apiRequest("/api/runtime").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 429, code: "quota_exceeded", message: "Sandbox quota exceeded" });
  });

  it("describes a non-JSON error response by status", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("<html>502</html>", { status: 502 })));

    const error = await apiRequest("/api/runtime").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 502, code: undefined, message: "Request failed: /api/runtime 502" });
  });

  it("gives up after the timeout with a timeout error", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })));

    const outcome = expect(apiRequest("/api/slow", { timeoutMs: 1_000 })).rejects.toMatchObject({ name: "ApiError", code: "timeout" });
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
  });

  it("leaves a caller's own abort untouched", async () => {
    vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    })));
    const controller = new AbortController();

    const outcome = expect(apiRequest("/api/slow", { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await outcome;
  });
});

describe("readApiResponse", () => {
  it("accepts an empty body", async () => {
    await expect(readApiResponse<null>(new Response(null, { status: 204 }), "/api/x")).resolves.toBeNull();
  });

  it("keeps an empty error message meaningful", async () => {
    await expect(readApiResponse(jsonResponse(500, {}), "/api/x")).rejects.toThrow("Request failed: /api/x 500");
  });

  it("shows the server explanation when the error field is only the status phrase", async () => {
    const error = await readApiResponse(jsonResponse(500, {
      error: "Internal Server Error",
      message: "CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10",
      code: "sandbox_checkpoint_failed",
    }), "/api/runtime").catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      status: 500,
      code: "sandbox_checkpoint_failed",
      message: "CreateSandboxSnapshot failed: LimitExceeded.SandboxSnapshot: Current: 10, Max: 10",
    });
  });
});
