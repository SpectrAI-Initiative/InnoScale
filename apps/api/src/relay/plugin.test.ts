import { createServer, type IncomingHttpHeaders } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import Fastify from "fastify";
import { parseModelMap, relayPlugin } from "./plugin";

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

async function buildApp() {
  const app = Fastify({ logger: false });
  await app.register(relayPlugin, {
    prefix: "/relay/v1",
    relayKey: "runtime-key",
    upstreamBaseUrl,
    upstreamApiKey: "provider-key",
  });
  return app;
}

describe("model relay", () => {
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
    expect(forwarded.messages).toEqual([{ role: "user", content: "hi" }]);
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
});

describe("parseModelMap", () => {
  it("parses pairs and ignores blank or malformed segments", () => {
    expect(parseModelMap("a=b, c = d ,x,y=")).toEqual({ a: "b", c: "d" });
    expect(parseModelMap("")).toEqual({});
    expect(parseModelMap(undefined)).toEqual({});
  });
});
