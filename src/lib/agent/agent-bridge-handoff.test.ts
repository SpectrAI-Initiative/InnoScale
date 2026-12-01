import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forwardToAgentBridge } from "./agent-bridge-handoff";

const fetchMock = vi.fn();

function request(signal?: AbortSignal) {
  return new NextRequest("http://localhost:3000/api/agent", {
    method: "POST",
    body: '{"messages":[]}',
    headers: {
      host: "localhost:3000",
      cookie: "INNOSCALE_session=abc; theme=dark",
      "content-type": "application/json",
    },
    signal,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.AGENT_BRIDGE_URL;
  fetchMock.mockReset();
});

describe("forwardToAgentBridge", () => {
  it("posts the request to the control plane and streams the answer back", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(
      new Response("data: {\"type\":\"start\"}\n\ndata: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-vercel-ai-ui-message-stream": "v1" },
      }),
    );
    const req = request();

    const response = await forwardToAgentBridge(req);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("x-vercel-ai-ui-message-stream")).toBe("v1");
    expect(await response.text()).toContain("data: [DONE]");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("http://api:8787/bridge/agent");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(req.body);
    expect(init.signal).toBe(req.signal);
    const headers = init.headers as Headers;
    expect(headers.get("cookie")).toBe("INNOSCALE_session=abc; theme=dark");
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.has("host")).toBe(false);
    expect(headers.has("content-length")).toBe(false);
  });

  it("uses AGENT_BRIDGE_URL when set", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValue(new Response("ok"));
    process.env.AGENT_BRIDGE_URL = " http://control-plane:8787/bridge/agent ";

    await forwardToAgentBridge(request());

    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://control-plane:8787/bridge/agent");
  });

  it("answers 502 instead of falling back when the bridge is unreachable", async () => {
    vi.stubGlobal("fetch", fetchMock);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    fetchMock.mockRejectedValue(new TypeError("fetch failed"));

    const response = await forwardToAgentBridge(request());

    expect(response.status).toBe(502);
    expect(await response.text()).toContain("unreachable");
    errorLog.mockRestore();
  });

  it("reports a client disconnect as an abort, not as an outage", async () => {
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        }),
    );
    const controller = new AbortController();

    const pending = forwardToAgentBridge(request(controller.signal));
    controller.abort();

    const response = await pending;
    expect(response.status).toBe(499);
  });
});
