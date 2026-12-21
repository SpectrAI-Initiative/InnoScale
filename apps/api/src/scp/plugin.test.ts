import { createServer, type IncomingHttpHeaders } from "node:http";
import Fastify from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { issueRelayToken, verifyRelayToken } from "../broker/credentials";
import { scpPlugin } from "./plugin";

const RELAY_KEY = "relay-key-for-tests";
const HUB_KEY = "hub-key-that-must-not-leak";
const SIGNING_KEY = "signing-key-for-tests";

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
      response.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "session-from-hub",
      });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("no upstream address");
  upstreamBaseUrl = `http://127.0.0.1:${address.port}/api/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

beforeEach(() => {
  captured.length = 0;
});

async function build(overrides: Partial<Parameters<typeof scpPlugin>[1]> = {}) {
  const app = Fastify({ logger: false });
  await app.register(scpPlugin, {
    prefix: "/scp/v1",
    relayKey: RELAY_KEY,
    upstreamBaseUrl,
    upstreamApiKey: HUB_KEY,
    verifyToken: async (token) => !!verifyRelayToken(SIGNING_KEY, token),
    ...overrides,
  });
  await app.ready();
  return app;
}

const CALL = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

function post(app: Awaited<ReturnType<typeof build>>, path: string, auth?: string, headers = {}) {
  return app.inject({
    method: "POST",
    url: path,
    headers: {
      "content-type": "application/json",
      ...(auth ? { authorization: auth } : {}),
      ...headers,
    },
    payload: CALL,
  });
}

describe("scp proxy", () => {
  it("attaches the Hub key the caller never sees", async () => {
    const app = await build();
    const response = await post(app, "/scp/v1/mcp/2/DrugSDA-Tool", `Bearer ${RELAY_KEY}`);
    expect(response.statusCode).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.headers["scp-hub-api-key"]).toBe(HUB_KEY);
    expect(captured[0]?.url).toBe("/api/v1/mcp/2/DrugSDA-Tool");
    // The caller's own credential must not be forwarded as the Hub's.
    expect(captured[0]?.headers.authorization).toBeUndefined();
    await app.close();
  });

  it("accepts a per-sandbox Broker token", async () => {
    const app = await build();
    const token = issueRelayToken(SIGNING_KEY, {
      sid: "sbx_1",
      uid: "user_1",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const response = await post(app, "/scp/v1/mcp/4/Origene-ChEMBL", `Bearer ${token}`);
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("refuses a request with no credential, before reaching the Hub", async () => {
    const app = await build();
    const response = await post(app, "/scp/v1/mcp/2/DrugSDA-Tool");
    expect(response.statusCode).toBe(401);
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("refuses a token this control plane did not sign", async () => {
    const app = await build();
    const forged = issueRelayToken("another-signing-key", {
      sid: "sbx_1",
      uid: "user_1",
      exp: Math.floor(Date.now() / 1000) + 600,
    });
    const response = await post(app, "/scp/v1/mcp/2/DrugSDA-Tool", `Bearer ${forged}`);
    expect(response.statusCode).toBe(401);
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("refuses a server path it does not recognise, so this is not an open proxy", async () => {
    const app = await build();
    for (const path of ["/scp/v1/mcp/2/Drug%2F..%2Fadmin", "/scp/v1/mcp/abc/Name"]) {
      const response = await post(app, path, `Bearer ${RELAY_KEY}`);
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    }
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("passes the MCP session id both ways", async () => {
    const app = await build();
    const response = await post(app, "/scp/v1/mcp/2/DrugSDA-Tool", `Bearer ${RELAY_KEY}`, {
      "mcp-session-id": "session-from-client",
    });
    expect(captured[0]?.headers["mcp-session-id"]).toBe("session-from-client");
    expect(response.headers["mcp-session-id"]).toBe("session-from-hub");
    await app.close();
  });

  it("reports a missing Hub key instead of calling the Hub without one", async () => {
    const app = await build({ upstreamApiKey: "" });
    const response = await post(app, "/scp/v1/mcp/2/DrugSDA-Tool", `Bearer ${RELAY_KEY}`);
    expect(response.statusCode).toBe(503);
    expect(captured).toHaveLength(0);
    await app.close();
  });

  it("forwards the DELETE that ends an MCP session", async () => {
    const app = await build();
    const response = await app.inject({
      method: "DELETE",
      url: "/scp/v1/mcp/2/DrugSDA-Tool",
      headers: { authorization: `Bearer ${RELAY_KEY}`, "mcp-session-id": "session-from-client" },
    });
    expect(response.statusCode).toBe(200);
    expect(captured[0]?.method).toBe("DELETE");
    await app.close();
  });
});
