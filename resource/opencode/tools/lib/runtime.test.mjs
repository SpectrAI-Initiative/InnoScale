import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderProtocol } from "./protocol.mjs";
import { SHELL_OUTPUT, TRIGGERS, startRelay } from "./relay.mjs";
import {
  PROVIDER_ID,
  PROVIDER_LOCKDOWN,
  SECRETS_DIR,
  assertAccess,
  createClient,
  dockerRunArgs,
  imageEnvironment,
  runtimeConfig,
} from "./runtime.mjs";

const servers = [];
const access = { password: "secret", relayUrl: "http://127.0.0.1:9/v1", relayKey: "relay-key", model: "relay-model" };

afterEach(async () => {
  while (servers.length > 0) await servers.pop().close();
});

async function serve(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const close = () =>
    new Promise((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolve);
    });
  servers.push({ close });
  return `http://127.0.0.1:${server.address().port}`;
}

describe("runtime configuration", () => {
  it("renders one provider that points at the Relay", () => {
    const config = JSON.parse(runtimeConfig(access));
    expect(config.model).toBe(`${PROVIDER_ID}/relay-model`);
    expect(config.share).toBe("disabled");
    expect(Object.keys(config.providers)).toEqual([PROVIDER_ID]);
    expect(config.providers[PROVIDER_ID].settings).toEqual({ baseURL: access.relayUrl, apiKey: access.relayKey });
    expect(Object.keys(config.providers[PROVIDER_ID].models)).toEqual(["relay-model"]);
  });

  it("makes the Relay the one provider in use, after whatever rules the control plane passes", () => {
    // OpenCode brings a provider of its own whose models need no credential, from a public endpoint; a
    // runtime that offered it beside the Relay's model let a session send its conversation there.
    const bare = JSON.parse(runtimeConfig(access));
    expect(bare.policies).toEqual(PROVIDER_LOCKDOWN);
    const policy = { action: "tool.use", resource: "shell:rm -rf *", effect: "deny" };
    const rules = JSON.parse(runtimeConfig({ ...access, policies: [policy] })).policies;
    expect(rules.slice(0, -PROVIDER_LOCKDOWN.length)).toEqual([policy]);
    expect(rules.slice(-PROVIDER_LOCKDOWN.length)).toEqual(PROVIDER_LOCKDOWN);
    // The statement deciding a provider is the last that names it, so no rule placed before these can
    // allow another provider.
    const last = (list, provider) => list.findLast((item) => item.action === "provider.use" && [provider, "*"].includes(item.resource));
    expect(last(rules, "opencode").effect).toBe("deny");
    expect(last(rules, PROVIDER_ID).effect).toBe("allow");
  });

  it("refuses to render a configuration with a missing value instead of silently dropping it", () => {
    // Passing the image's environment variables where the access object was expected once produced
    // `"settings": {}` and a runtime that could not reach any model.
    const environment = imageEnvironment(access);
    expect(() => runtimeConfig(environment)).toThrow(/needs a relayUrl/);
    expect(() => runtimeConfig({ ...access, relayKey: "" })).toThrow(/needs a relayKey/);
  });

  it("takes a password only when the Broker passes one, and insists on tickets otherwise", () => {
    const ticket = { publicKey: "raw-key", sandboxId: "sbx_1", privateKey: "not-passed" };
    expect(() => assertAccess({ ...access, password: undefined })).toThrow(/needs a password or a ticket key/);
    expect(() => assertAccess({ ...access, password: "" })).toThrow(/password, when it is given/);
    // Nothing names the password then: the server makes one up that nobody knows.
    const bare = { ...access, password: undefined, ticket };
    expect(assertAccess(bare).password).toBeUndefined();
    expect(imageEnvironment(bare)).not.toHaveProperty("OPENCODE_SERVER_PASSWORD");
    expect(runtimeConfig(bare)).toContain('"apiKey":"relay-key"');
  });

  it("names the environment variables the image documents", () => {
    expect(imageEnvironment(access)).toEqual({
      OPENCODE_SERVER_PASSWORD: "secret",
      INNOSCALE_RELAY_BASE_URL: access.relayUrl,
      INNOSCALE_RELAY_API_KEY: "relay-key",
      INNOSCALE_RELAY_MODEL: "relay-model",
    });
  });
});

describe("docker run arguments", () => {
  const tempDirs = [];
  const options = () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-runtime-test-"));
    tempDirs.push(dataDir);
    const workspace = path.join(dataDir, "workspace");
    fs.mkdirSync(workspace);
    return { image: "innoscale-opencode-runtime:v9", port: 4100, name: "runtime-test", access, workspace, dataDir };
  };
  const env = (args) => Object.fromEntries(args.flatMap((arg, index) => (arg === "--env" ? [[args[index + 1].split("=")[0], args[index + 1]]] : [])));
  afterEach(() => {
    while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  });

  it("gives the image the Broker's mounts and its credentials as files", () => {
    const input = options();
    const args = dockerRunArgs(input);
    const volumes = args.flatMap((arg, index) => (arg === "--volume" ? [args[index + 1]] : []));
    expect(volumes).toEqual([
      `${path.resolve(input.workspace)}:/workspace`,
      `${path.join(input.dataDir, "container-data")}:/data/opencode`,
      `${path.join(input.dataDir, "secrets")}:${SECRETS_DIR}:ro`,
    ]);
    expect(env(args)).toEqual({
      INNOSCALE_RELAY_BASE_URL: `INNOSCALE_RELAY_BASE_URL=${access.relayUrl}`,
      INNOSCALE_RELAY_MODEL: "INNOSCALE_RELAY_MODEL=relay-model",
      OPENCODE_SERVER_PASSWORD_FILE: `OPENCODE_SERVER_PASSWORD_FILE=${SECRETS_DIR}/OPENCODE_SERVER_PASSWORD`,
      INNOSCALE_RELAY_API_KEY_FILE: `INNOSCALE_RELAY_API_KEY_FILE=${SECRETS_DIR}/INNOSCALE_RELAY_API_KEY`,
    });
    // Nothing secret is on the command line, where `ps` would show it; the files carry it instead.
    expect(args.join("\n")).not.toMatch(/\bsecret\b|relay-key/);
    expect(fs.readFileSync(path.join(input.dataDir, "secrets", "OPENCODE_SERVER_PASSWORD"), "utf8")).toBe("secret\n");
    expect(fs.readFileSync(path.join(input.dataDir, "secrets", "INNOSCALE_RELAY_API_KEY"), "utf8")).toBe("relay-key\n");
    expect(args.slice(0, 5)).toEqual(["run", "--rm", "--detach", "--name", "runtime-test"]);
    expect(args).toContain("127.0.0.1:4100:4096");
    expect(args.at(-1)).toBe(input.image);
  });

  it("passes the credentials as plain variables on request, with nothing mounted for them", () => {
    const args = dockerRunArgs({ ...options(), secrets: "env" });
    expect(env(args)).toEqual({
      OPENCODE_SERVER_PASSWORD: "OPENCODE_SERVER_PASSWORD=secret",
      INNOSCALE_RELAY_BASE_URL: `INNOSCALE_RELAY_BASE_URL=${access.relayUrl}`,
      INNOSCALE_RELAY_API_KEY: "INNOSCALE_RELAY_API_KEY=relay-key",
      INNOSCALE_RELAY_MODEL: "INNOSCALE_RELAY_MODEL=relay-model",
    });
    expect(args.join("\n")).not.toContain(SECRETS_DIR);
  });

  it("gives the image the ticket public key and the sandbox id when tickets are configured", () => {
    const ticket = { publicKey: "raw-key", sandboxId: "sbx_1", privateKey: "not-passed" };
    const input = { ...options(), access: { ...access, ticket } };
    const files = dockerRunArgs(input);
    expect(env(files)).toMatchObject({
      INNOSCALE_SANDBOX_ID: "INNOSCALE_SANDBOX_ID=sbx_1",
      INNOSCALE_TICKET_PUBLIC_KEY_FILE: `INNOSCALE_TICKET_PUBLIC_KEY_FILE=${SECRETS_DIR}/INNOSCALE_TICKET_PUBLIC_KEY`,
    });
    expect(env(files)).not.toHaveProperty("INNOSCALE_TICKET_PUBLIC_KEY");
    expect(fs.readFileSync(path.join(input.dataDir, "secrets", "INNOSCALE_TICKET_PUBLIC_KEY"), "utf8")).toBe("raw-key\n");
    // The private key signs in the control plane; it never travels.
    expect(files.join("\n")).not.toContain("not-passed");

    const plain = dockerRunArgs({ ...input, secrets: "env" });
    expect(env(plain)).toMatchObject({
      INNOSCALE_TICKET_PUBLIC_KEY: "INNOSCALE_TICKET_PUBLIC_KEY=raw-key",
      INNOSCALE_SANDBOX_ID: "INNOSCALE_SANDBOX_ID=sbx_1",
    });
    expect(imageEnvironment({ ...access, ticket })).toMatchObject({
      INNOSCALE_TICKET_PUBLIC_KEY: "raw-key",
      INNOSCALE_SANDBOX_ID: "sbx_1",
    });
  });

  it("passes no password at all when the Broker gives none, whichever way the credentials travel", () => {
    const ticket = { publicKey: "raw-key", sandboxId: "sbx_1", privateKey: "not-passed" };
    const input = { ...options(), access: { ...access, password: undefined, ticket } };
    const files = dockerRunArgs(input);
    expect(env(files)).not.toHaveProperty("OPENCODE_SERVER_PASSWORD_FILE");
    expect(fs.existsSync(path.join(input.dataDir, "secrets", "OPENCODE_SERVER_PASSWORD"))).toBe(false);
    const plain = dockerRunArgs({ ...input, secrets: "env" });
    expect(env(plain)).not.toHaveProperty("OPENCODE_SERVER_PASSWORD");
  });
});

describe("SSE client", () => {
  it("reads data-only frames the way the pinned upstream sends them", async () => {
    const baseUrl = await serve((request, response) => {
      if (request.url !== "/api/event") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"id":"evt_1","created":5,"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"Hel"}}\n\n');
      response.write('data: {"id":"evt_2","created":6,"type":"session.text.delta","data":{"sessionID":"ses_1","delta":"lo"}}\r\n\r\n');
      response.write("event: named\ndata: {\"type\":\"legacy.part\",\"data\":{\"n\":1}}\n\n");
      response.end();
    });
    const client = createClient({ baseUrl, password: "x" });
    const subscription = await client.subscribe("/api/event");
    const events = [];
    for await (const event of subscription.events) events.push(event);
    expect(events.map((event) => event.type)).toEqual(["session.text.delta", "session.text.delta", "legacy.part"]);
    expect(events[0]).toMatchObject({ id: "evt_1", created: 5, payload: { sessionID: "ses_1", delta: "Hel" } });
    expect(events[1].payload.delta).toBe("lo");
    expect(events[2].envelope).toEqual({ type: "legacy.part", data: { n: 1 } });
  });

  it("takes the reader of the stream at once, before any event is asked for", async () => {
    // The client library (undici) cancels the body of a Response collected while its body is neither locked nor
    // read, with the reason "Response object has been garbage collected". A turn subscribes, posts its prompt and
    // reads only once the prompt is answered, most of a second later; with the reader taken at the first read
    // instead, a collection in that time cut the stream, empty — in about one sandbox in twenty (fourteenth
    // round).
    const frame = new TextEncoder().encode('data: {"type":"server.connected","data":{"stream":"s_1"}}\n\n');
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(frame);
      },
    });
    vi.stubGlobal("fetch", async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    try {
      const subscription = await createClient({ baseUrl: "http://127.0.0.1:9" }).subscribe("/api/event");
      expect(body.locked).toBe(true);
      const events = subscription.events[Symbol.asyncIterator]();
      expect((await events.next()).value).toMatchObject({ type: "server.connected", payload: { stream: "s_1" } });
      subscription.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("refuses an answer of 200 that is not a stream of events", async () => {
    const baseUrl = await serve((request, response) => {
      response.writeHead(200, { "content-type": "application/json" }).end('{"data":{}}');
    });
    await expect(createClient({ baseUrl }).subscribe("/api/event")).rejects.toThrow(
      "/api/event answered 200 as application/json, not a stream of events",
    );
  });

  it("sends the server password as the Gateway will", async () => {
    let authorization;
    const baseUrl = await serve((request, response) => {
      authorization = request.headers.authorization;
      response.writeHead(200, { "content-type": "application/json" }).end('{"data":{"version":"1.2.3"}}');
    });
    const client = createClient({ baseUrl, password: "pw" });
    const info = await client.request("GET", "/api/info");
    expect(authorization).toBe(`Basic ${Buffer.from("opencode:pw").toString("base64")}`);
    expect(info.data.data.version).toBe("1.2.3");
    // The text as it came, for a check that looks through an answer for a credential.
    expect(info.text).toBe('{"data":{"version":"1.2.3"}}');
  });

  it("sends no authorization when it has neither a password nor a signer", async () => {
    let authorization = "set";
    const baseUrl = await serve((request, response) => {
      authorization = request.headers.authorization;
      response.writeHead(401).end();
    });
    const response = await createClient({ baseUrl }).request("GET", "/api/info");
    expect(authorization).toBeUndefined();
    expect(response.status).toBe(401);
  });

  it("presents a fresh ticket on every request when given a signer instead of the password", async () => {
    const authorizations = [];
    const baseUrl = await serve((request, response) => {
      authorizations.push(request.headers.authorization);
      response.writeHead(200, { "content-type": "application/json" }).end('{"data":{}}');
    });
    let count = 0;
    const client = createClient({ baseUrl, ticket: () => `ticket-${(count += 1)}` });
    await client.request("GET", "/api/info");
    await client.request("GET", "/api/session");
    expect(authorizations).toEqual(["Bearer ticket-1", "Bearer ticket-2"]);
  });
});

describe("mock relay", () => {
  it("streams a text reply and records the request", async () => {
    const relay = await startRelay({ apiKey: "k", model: "m" });
    servers.push({ close: relay.close });
    const response = await fetch(`${relay.url}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer k", "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream: true, messages: [{ role: "user", content: "Say hello." }] }),
    });
    const text = await response.text();
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const streamed = text
      .split("\n\n")
      .filter((frame) => frame.startsWith("data: {"))
      .map((frame) => JSON.parse(frame.slice(6)))
      .map((chunk) => chunk.choices[0].delta.content)
      .join("");
    expect(streamed).toBe("Hello from the InnoScale mock relay.");
    expect(relay.requests).toEqual([{ method: "POST", path: "/v1/chat/completions", authorized: true }]);
  });

  it("answers a marked prompt with a tool call, and quotes the tool result that follows", async () => {
    const relay = await startRelay({ apiKey: "k", model: "m" });
    servers.push({ close: relay.close });
    const tools = ["read", "shell"].map((name) => ({ type: "function", function: { name, parameters: {} } }));
    const post = (messages) =>
      fetch(`${relay.url}/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer k", "content-type": "application/json" },
        body: JSON.stringify({ model: "m", stream: false, tools, messages }),
      }).then((response) => response.json());

    const call = await post([{ role: "user", content: `${TRIGGERS.shell} Run it.` }]);
    expect(call.choices[0]).toMatchObject({
      finish_reason: "tool_calls",
      message: { tool_calls: [{ function: { name: "shell" } }] },
    });
    expect(JSON.parse(call.choices[0].message.tool_calls[0].function.arguments).command).toContain(SHELL_OUTPUT);

    const after = await post([
      { role: "user", content: `${TRIGGERS.shell} Run it.` },
      { role: "assistant", content: null },
      { role: "tool", content: `${SHELL_OUTPUT}\n` },
    ]);
    expect(after.choices[0].message.content).toContain(`SMOKE_TOOL_OK ${SHELL_OUTPUT}`);

    // Title-generation style requests carry no tools and must get plain text, never a tool call.
    const title = await post([{ role: "user", content: `Title: ${TRIGGERS.shell} Run it.` }]);
    expect(title.choices[0].finish_reason).toBe("stop");
  });

  it("refuses requests without the relay key", async () => {
    const relay = await startRelay({ apiKey: "k", model: "m" });
    servers.push({ close: relay.close });
    const response = await fetch(`${relay.url}/models`);
    expect(response.status).toBe(401);
    expect(relay.requests[0].authorized).toBe(false);
  });
});

describe("protocol notes", () => {
  const openapi = {
    paths: {
      "/api/event": {
        get: {
          operationId: "event.subscribe",
          parameters: [{ name: "types", in: "query", schema: { anyOf: [{ type: "string", enum: ["server.connected", "session.text.delta"] }] } }],
          responses: { "200": { content: { "text/event-stream": { schema: { type: "object" } } } } },
        },
      },
      "/api/session": {
        post: {
          operationId: "session.create",
          requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/SessionCreate" } } } },
          responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/SessionCreateResponse" } } } } },
        },
      },
      "/api/session/{sessionID}/prompt": {
        post: {
          operationId: "session.prompt",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } } } },
          responses: { "200": { content: { "application/json": { schema: { type: "object", properties: { data: { $ref: "#/components/schemas/Session.Inbox.User" } } } } } } },
        },
      },
      "/api/pair": { post: { operationId: "server.pair", responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } } } },
      "/api/pty/{ptyID}/connect": {
        get: { operationId: "pty.connect", summary: "Connect to PTY|session", description: "WebSocket upgrade", responses: {} },
      },
    },
    components: {
      schemas: {
        SessionCreate: { type: "object", properties: { location: {}, permissions: {} }, required: [] },
        SessionCreateResponse: { type: "object", properties: { data: { $ref: "#/components/schemas/Session.Info" } } },
        "Session.Inbox.User": { type: "object" },
        "Session.Info": { type: "object" },
      },
    },
  };
  const pin = { pinId: "v9.9.9", upstream: { tag: "v9.9.9", commit: "a".repeat(40) }, patchesSeries: "none" };
  const smoke = {
    pinId: "v9.9.9",
    eventCount: 3,
    checks: [{ name: "a", ok: true }, { name: "b", ok: false }],
    eventTypes: ["server.connected", "session.text.delta"],
    samples: { "session.text.delta": { type: "session.text.delta", location: { directory: "<workspace>" }, data: { sessionID: "ses_1", delta: "Hi" } } },
  };

  it("describes the declared protocol and what the smoke run observed", () => {
    const notes = renderProtocol({ pin, version: "9.9.9", openapi, smoke, generatedAt: "2026-01-01T00:00:00.000Z" });
    expect(notes).toContain("# OpenCode 协议清单：v9.9.9");
    expect(notes).toContain("| OpenCode 版本 | 9.9.9");
    expect(notes).toContain("2 / 2 种事件被触发，共 3 条；1/2 项检查通过");
    expect(notes).toMatch(/\| `session.text.delta` \| sessionID, delta \| 是 \|/);
    expect(notes).toContain("| POST | `/api/session` | session.create | location, permissions | SessionCreateResponse |");
    expect(notes).toContain("**text**");
    expect(notes).toContain("| Session.Inbox.User |");
    expect(notes).toContain("| GET | `/api/pty/{ptyID}/connect` | pty.connect | Connect to PTY\\|session |");
    expect(notes).toContain("| `/api/pair` |");
  });

  it("says so when no smoke run exists", () => {
    const notes = renderProtocol({ pin, version: "9.9.9", openapi, smoke: undefined });
    expect(notes).toContain("尚未在本机冒烟，只有声明部分");
  });
});
