import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { issueRelayToken, verifyRelayToken } from "../broker/credentials";
import { parseModelMap, relayPlugin, searchCapabilities } from "./plugin";

interface Captured {
  url?: string;
  method?: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const captured: Captured[] = [];
let upstream: ReturnType<typeof createServer>;
let upstreamBaseUrl = "";

beforeAll(async () => {
  upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      captured.push({
        url: request.url,
        method: request.method,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: {\"choices\":[]}\n\n");
      response.write("data: [DONE]\n\n");
      response.end();
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("no upstream address");
  upstreamBaseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

async function buildApp(verifyToken?: (token: string) => Promise<boolean>) {
  const app = Fastify({ logger: false });
  await app.register(relayPlugin, {
    prefix: "/relay/v1",
    relayKey: "runtime-key",
    upstreamBaseUrl,
    upstreamApiKey: "provider-key",
    verifyToken,
  });
  return app;
}

describe("model relay", () => {
  it.each([
    ["只回复 C26。", false],
    ["请直接列出80种矿物，不使用工具。", false],
    ["Reply only with OK26", false],
    ["读取我指定的 qa26b.txt", true],
    ["Search NASA APOD", true],
  ])("scopes tools for %s", async (content, allowed) => {
    const app = await buildApp();
    try {
      const response = await app.inject({
        method: "POST", url: "/relay/v1/chat/completions",
        headers: { authorization: "Bearer runtime-key", "content-type": "application/json" },
        payload: { messages: [{ role: "system", content: "Original" }, { role: "user", content }],
          tools: [{ type: "function", function: { name: "read" } }], tool_choice: "auto" },
      });
      expect(response.statusCode).toBe(200);
      const forwarded = JSON.parse(captured.at(-1)!.body);
      expect(forwarded.messages[0].content).toContain("Original");
      expect(forwarded.messages[1].content).toBe(content);
      expect(Boolean(forwarded.tools)).toBe(allowed);
      expect(Boolean(forwarded.tool_choice)).toBe(allowed);
    } finally {
      await app.close();
    }
  });

  it("reports only the search capabilities offered on this turn", () => {
    const tools = ["web_search", "webfetch", "private_tool"].map(name => ({
      type: "function", function: { name, description: "private" },
    }));
    expect(searchCapabilities(tools)).toEqual({
      webSearch: true, webFetch: true, builtinSearch: false, legacySearch: false,
    });
    expect(searchCapabilities([null, { function: { name: "deepseek_search" } }])).toEqual({
      webSearch: false, webFetch: false, builtinSearch: false, legacySearch: true,
    });
    expect(searchCapabilities(undefined).webSearch).toBe(false);
  });

  it("rejects a missing or wrong relay key without calling the provider", async () => {
    const app = await buildApp();
    captured.length = 0;

    const missing = await app.inject({
      method: "POST",
      url: "/relay/v1/chat/completions",
      headers: { "content-type": "application/json" },
      payload: "{}",
    });
    const wrong = await app.inject({
      method: "POST",
      url: "/relay/v1/chat/completions",
      headers: { authorization: "Bearer nope", "content-type": "application/json" },
      payload: "{}",
    });

    expect(missing.statusCode).toBe(401);
    expect(wrong.statusCode).toBe(401);
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("accepts a sandbox's relay token only while the verifier says its sandbox is live", async () => {
    const live = new Set(["sbx_live"]);
    const app = await buildApp(async (token) => {
      const claims = verifyRelayToken("runtime-key", token);
      return !!claims && live.has(claims.sid);
    });
    const exp = Math.floor(Date.now() / 1000) + 600;
    const call = (token: string) =>
      app.inject({
        method: "POST",
        url: "/relay/v1/chat/completions",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        payload: "{}",
      });
    captured.length = 0;

    const ok = await call(issueRelayToken("runtime-key", { sid: "sbx_live", uid: "u1", exp }));
    const released = await call(issueRelayToken("runtime-key", { sid: "sbx_gone", uid: "u1", exp }));
    const expired = await call(issueRelayToken("runtime-key", { sid: "sbx_live", uid: "u1", exp: exp - 1200 }));
    const forged = await call(issueRelayToken("other-key", { sid: "sbx_live", uid: "u1", exp }));

    expect(ok.statusCode).toBe(200);
    expect([released.statusCode, expired.statusCode, forged.statusCode]).toEqual([401, 401, 401]);
    expect(captured).toHaveLength(1);
    expect(captured[0].headers.authorization).toBe("Bearer provider-key");
    await app.close();
  });

  it("refuses a relay token when no verifier is configured", async () => {
    const app = await buildApp();
    const token = issueRelayToken("runtime-key", { sid: "s", uid: "u", exp: Math.floor(Date.now() / 1000) + 600 });
    const result = await app.inject({
      method: "POST",
      url: "/relay/v1/chat/completions",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: "{}",
    });
    expect(result.statusCode).toBe(401);
    await app.close();
  });

  it("swaps the key and streams the provider response back untouched", async () => {
    const app = await buildApp();
    captured.length = 0;
    const payload = JSON.stringify({
      model: "deepseek-v4.1-flash",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
    });

    const response = await app.inject({
      method: "POST",
      url: "/relay/v1/chat/completions",
      headers: {
        authorization: "Bearer runtime-key",
        accept: "text/event-stream",
        "content-type": "application/json",
      },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/event-stream");
    expect(response.headers["x-accel-buffering"]).toBe("no");
    expect(response.body).toContain("data: [DONE]");

    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.url).toBe("/v1/chat/completions");
    expect(captured[0]?.headers.authorization).toBe("Bearer provider-key");
    expect(captured[0]?.headers.accept).toBe("text/event-stream");
    expect(captured[0]?.body).toBe(payload);
    await app.close();
  });

  it("rewrites the model name when a map is configured and leaves the rest of the body alone", async () => {
    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl,
      upstreamApiKey: "provider-key",
      modelMap: { "deepseek-v4.1-flash": "deepseek-flash" },
    });
    captured.length = 0;
    const payload = JSON.stringify({
      model: "deepseek-v4.1-flash",
      stream: true,
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read", parameters: {} } }],
    });

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(captured).toHaveLength(1);
    const forwarded = JSON.parse(captured[0].body);
    expect(forwarded.model).toBe("deepseek-flash");
    expect(forwarded.messages.at(-1)).toEqual({ role: "user", content: "hi" });
    expect(forwarded.messages[0].content).toContain("Do not explore directories");
    expect(forwarded.tools).toEqual([{ type: "function", function: { name: "read", parameters: {} } }]);
    expect(forwarded.stream).toBe(true);
    await app.close();
  });

  it("forwards a model the map does not know unchanged", async () => {
    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl,
      upstreamApiKey: "provider-key",
      modelMap: { "deepseek-v4.1-flash": "deepseek-flash" },
    });
    captured.length = 0;

    await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: JSON.stringify({ model: "deepseek-v4-pro", messages: [] }),
    });

    expect(JSON.parse(captured[0].body).model).toBe("deepseek-v4-pro");
    await app.close();
  });

  it("rejects a body that is not JSON when a map is configured", async () => {
    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl,
      upstreamApiKey: "provider-key",
      modelMap: { a: "b" },
    });
    captured.length = 0;

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: "{not json",
    });

    expect(response.statusCode).toBe(400);
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("answers 502 when the provider cannot be reached", async () => {
    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: "http://127.0.0.1:9/v1",
      upstreamApiKey: "provider-key",
    });

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: "{}",
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: { message: "Relay upstream unavailable", type: "server_error" } });
    await app.close();
  });

  it("takes a client that goes away mid-stream as that, not as a failure of the relay", async () => {
    // What happens when the runtime interrupts a turn: it stops reading the
    // model's answer. The upstream has started answering and stays open.
    let hanging: ServerResponse | undefined;
    const slow = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: {\"choices\":[]}\n\n");
      hanging = response;
    });
    await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
    const address = slow.address();
    if (!address || typeof address === "string") throw new Error("no upstream address");

    const logged: string[] = [];
    const app = Fastify({ logger: { level: "info", stream: { write(chunk: string) { logged.push(chunk); } } } });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: `http://127.0.0.1:${address.port}/v1`,
      upstreamApiKey: "provider-key",
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const local = app.server.address();
    if (!local || typeof local === "string") throw new Error("no relay address");

    try {
      const client = new AbortController();
      const response = await fetch(`http://127.0.0.1:${local.port}/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer k", "content-type": "application/json" },
        body: JSON.stringify({ model: "m", stream: true, messages: [] }),
        signal: client.signal,
      });
      const reader = response.body!.getReader();
      // The answer has started to arrive; then the runtime walks away.
      await reader.read();
      client.abort();

      for (let waited = 0; waited < 50 && !logged.some((line) => line.includes("relay client went away")); waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      // Let whatever the handler still throws be logged before it is looked for.
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(logged.some((line) => line.includes("relay client went away"))).toBe(true);
      expect(logged.filter((line) => line.includes('"level":50') || line.includes("Promise errored"))).toEqual([]);
    } finally {
      hanging?.end();
      await app.close();
      await new Promise<void>((resolve) => slow.close(() => resolve()));
    }
  });
});

describe("parseModelMap", () => {
  it("parses pairs and ignores blank or malformed segments", () => {
    expect(parseModelMap("a=b, c = d ,x,y=")).toEqual({ a: "b", c: "d" });
    expect(parseModelMap("")).toEqual({});
    expect(parseModelMap(undefined)).toEqual({});
  });
});

function sseResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

/** A response whose body never yields a chunk until the abort signal fires. */
function hungResponse(init: RequestInit): Response {
  const hung = new ReadableStream<Uint8Array>({
    start(controller) {
      init.signal?.addEventListener("abort", () => {
        try { controller.error(new Error("aborted")); } catch { /* closed */ }
      });
    },
  });
  return new Response(hung, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("relay first-byte timeout and retry", () => {
  it("retries when the upstream hangs before the first byte, then succeeds", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls += 1;
      return calls === 1
        ? hungResponse(init)
        : sseResponse('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    }) as unknown as typeof fetch;

    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: "http://unused/v1",
      upstreamApiKey: "p",
      firstByteTimeoutMs: 40,
      maxRetries: 2,
      retryDelayMs: 5,
      fetchImpl,
    });

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: JSON.stringify({ model: "m", messages: [] }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("data: [DONE]");
    expect(calls).toBe(2);
    await app.close();
  });

  it("returns 504 when every attempt hangs past the deadline", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      calls += 1;
      return hungResponse(init);
    }) as unknown as typeof fetch;

    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: "http://unused/v1",
      upstreamApiKey: "p",
      firstByteTimeoutMs: 40,
      maxRetries: 1,
      retryDelayMs: 5,
      fetchImpl,
    });

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: JSON.stringify({ model: "m", messages: [] }),
    });

    expect(response.statusCode).toBe(504);
    expect(response.json().error.message).toBe("Relay upstream timed out");
    expect(calls).toBe(2); // initial + 1 retry
    await app.close();
  });

  it("does not retry once bytes have started streaming", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return sseResponse('data: {"choices":[]}\n\ndata: [DONE]\n\n');
    }) as unknown as typeof fetch;

    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: "http://unused/v1",
      upstreamApiKey: "p",
      firstByteTimeoutMs: 1_000,
      maxRetries: 2,
      fetchImpl,
    });

    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: JSON.stringify({ model: "m", messages: [] }),
    });
    expect(response.statusCode).toBe(200);
    expect(calls).toBe(1);
    await app.close();
  });

  it("aborts a stalled SSE stream when no subsequent chunk arrives within streamIdleTimeoutMs", async () => {
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'));
        // Never enqueue again and never close.
      },
    });
    const fetchImpl = (async () =>
      new Response(stalled, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as unknown as typeof fetch;

    const app = Fastify({ logger: false });
    await app.register(relayPlugin, {
      relayKey: "k",
      upstreamBaseUrl: "http://unused/v1",
      upstreamApiKey: "p",
      streamIdleTimeoutMs: 50,
      fetchImpl,
    });

    const started = Date.now();
    const response = await app.inject({
      method: "POST",
      url: "/chat/completions",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      payload: JSON.stringify({ model: "m", stream: true, messages: [] }),
    });

    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('"content":"hi"');
    expect(Date.now() - started).toBeLessThan(1_000);
    await app.close();
  });
});
