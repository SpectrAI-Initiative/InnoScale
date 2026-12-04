import { createPublicKey, verify } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DATABASE_FILE, databasePath, inspectDatabase } from "./checkpoint.mjs";
import { exportSession, messageParts } from "./export.mjs";
import { startGateway } from "./gateway.mjs";
import { TICKET_MAX_TTL_SECONDS, createTicketIssuer, signTicket } from "./ticket.mjs";

const tempDirs = [];
const servers = [];
afterEach(async () => {
  while (servers.length > 0) await servers.pop()();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
});
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "innoscale-lib-test-"));
  tempDirs.push(dir);
  return dir;
}
async function serve(handler) {
  const sockets = new Set();
  const server = http.createServer(handler);
  server.on("connection", (socket) => sockets.add(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(
    () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  );
  return { url: `http://127.0.0.1:${server.address().port}`, close: servers.at(-1) };
}
const decode = (jwt) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8"));

describe("runtime ticket", () => {
  const claims = { sandboxId: "ses_sandbox", opencodeSessionId: "ses_1", userId: "usr_1" };

  it("signs a JWT the runtime's public key verifies, naming the sandbox, the session and the user", () => {
    const issuer = createTicketIssuer();
    expect(Buffer.from(issuer.publicKey, "base64url")).toHaveLength(32);
    const now = Date.UTC(2026, 0, 1);
    const jwt = signTicket(issuer.privateKey, claims, { now, ttlSeconds: 30 });
    const [header, payload, signature] = jwt.split(".");
    expect(decode(jwt)).toEqual({ ...claims, iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 30 });
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ alg: "EdDSA", typ: "JWT" });
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(issuer.publicKey, "base64url")]), format: "der", type: "spki" });
    expect(verify(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(true);
  });

  it("refuses to sign a ticket that does not name everything it must", () => {
    const { privateKey } = createTicketIssuer();
    expect(() => signTicket(privateKey, { ...claims, userId: "" })).toThrow(/needs userId/);
    expect(() => signTicket(privateKey, { sandboxId: "s" })).toThrow(/opencodeSessionId, userId/);
  });

  it("expires within seconds, so a leaked ticket is worth little for long", () => {
    const { privateKey } = createTicketIssuer();
    const now = Date.now();
    expect(decode(signTicket(privateKey, claims, { now, ttlSeconds: 5 })).exp).toBe(Math.floor(now / 1000) + 5);
    expect(decode(signTicket(privateKey, claims, { now: now - 60_000 })).exp).toBeLessThan(Math.floor(now / 1000));
  });

  it("refuses to sign for longer than the runtime takes, unless told that the refusal is what is under test", () => {
    const { privateKey } = createTicketIssuer();
    const now = Date.UTC(2026, 0, 1);
    expect(decode(signTicket(privateKey, claims, { now, ttlSeconds: TICKET_MAX_TTL_SECONDS })).exp).toBe(Math.floor(now / 1000) + TICKET_MAX_TTL_SECONDS);
    for (const ttlSeconds of [TICKET_MAX_TTL_SECONDS + 1, 24 * 60 * 60]) {
      expect(() => signTicket(privateKey, claims, { ttlSeconds })).toThrow(/would outlive .* the runtime takes, and be refused there/);
      expect(decode(signTicket(privateKey, claims, { now, ttlSeconds, longer: true })).exp).toBe(Math.floor(now / 1000) + ttlSeconds);
    }
    for (const ttlSeconds of [0, -30, Number.NaN, "30", null]) {
      expect(() => signTicket(privateKey, claims, { ttlSeconds, longer: true }), String(ttlSeconds)).toThrow(/must be a positive number of seconds/);
    }
  });
});

describe("session export (the L1 shape)", () => {
  const client = (pages, calls) => ({
    async request(method, route) {
      calls.push(route);
      if (route === "/api/session/ses_1") return { status: 200, data: { data: { id: "ses_1" } } };
      const page = route.includes("cursor=") ? pages[1] : pages[0];
      return { status: 200, data: page };
    },
  });

  it("reads the session and follows the message cursor, keeping every message as the API sends it", async () => {
    const calls = [];
    const pages = [
      {
        data: [
          { id: "msg_1", type: "user", text: "hi" },
          { id: "msg_2", type: "assistant", content: [{ type: "tool", name: "read" }] },
        ],
        cursor: { next: "msg_3" },
      },
      { data: [{ id: "msg_3", type: "idle" }], cursor: {} },
    ];
    const snapshot = await exportSession(client(pages, calls), "ses_1");
    expect(calls).toEqual([
      "/api/session/ses_1",
      "/api/session/ses_1/message?limit=200&order=asc",
      "/api/session/ses_1/message?limit=200&cursor=msg_3",
    ]);
    expect(snapshot.session).toEqual({ id: "ses_1" });
    // Every message stays as the API sent it: this pin puts a user message's text in `text` and an assistant
    // message's parts in `content`, and an idle message has neither.
    expect(snapshot.messages).toEqual([...pages[0].data, ...pages[1].data]);
    expect(snapshot.messages.flatMap(messageParts)).toEqual([{ type: "tool", name: "read" }]);
    expect(messageParts({ role: "user", parts: [{ type: "text" }] })).toEqual([{ type: "text" }]);
    expect(new Date(snapshot.exportedAt).toString()).not.toBe("Invalid Date");
  });

  it("fails loudly when the session is not there", async () => {
    await expect(exportSession({ request: async () => ({ status: 404 }) }, "ses_x")).rejects.toThrow(/answered 404/);
  });
});

describe("L2 database", () => {
  it("is the one SQLite file under the data directory, wherever the runtime put XDG_DATA_HOME", () => {
    expect(databasePath("C:/data/container-data").replace(/\\/g, "/")).toBe("C:/data/container-data/data/opencode/opencode.db");
  });

  it("reads every table with its row count and the saved approvals from a copy, leaving the file as it was", () => {
    const dir = tempDir();
    const file = path.join(dir, "data", "opencode", DATABASE_FILE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY); CREATE TABLE permission (id TEXT, action TEXT, resource TEXT)");
    db.exec("INSERT INTO session_v2 VALUES ('ses_1'), ('ses_2'); INSERT INTO permission VALUES ('p', 'shell', 'echo innoscale-smoke >> *')");
    db.close();
    const before = fs.readFileSync(file);
    const inspection = inspectDatabase(file);
    expect(inspection.tables).toEqual({ session_v2: 2, permission: 1 });
    expect(inspection.permissions).toEqual([{ action: "shell", resource: "echo innoscale-smoke >> *" }]);
    expect(inspection.bytes).toBeGreaterThan(0);
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(() => inspectDatabase(path.join(dir, "missing.db"))).toThrow(/does not exist/);
  });
});

describe("mock gateway", () => {
  async function setup(handler, openapi) {
    const parent = tempDir();
    const appDir = path.join(parent, "v9.9.9");
    fs.mkdirSync(path.join(appDir, "embed"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "embed", "opencode-app.js"), "export const mount = () => {};");
    fs.writeFileSync(path.join(appDir, "embed", "opencode-app.css"), "body{}");
    fs.writeFileSync(path.join(appDir, "index.html"), "<!doctype html><title>standalone</title>");
    fs.writeFileSync(path.join(parent, "secret.txt"), "outside the App directory");
    // The runtime answers the Gateway's one question of its own, for the routes; `handler` sees the rest.
    // `asked` is every path the runtime was asked for, that one included.
    const asked = [];
    const runtime = await serve((request, response) => {
      asked.push(request.url);
      if (request.url !== "/openapi.json") return handler(request, response);
      if (!openapi) return response.writeHead(404).end();
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(openapi));
    });
    const issuer = createTicketIssuer();
    const gateway = await startGateway({ appDir, pinId: "v9.9.9", runtime: { baseUrl: runtime.url }, ticket: { privateKey: issuer.privateKey, sandboxId: "sbx_1" }, userId: "usr_1" });
    servers.push(gateway.close);
    return { gateway, issuer, key: createPublicKey(issuer.privateKey), appDir, asked };
  }

  // A request sent as written, with the headers fetch would not carry: those of the hop among them.
  const sent = (url, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(url, { method, headers }, (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      });
      request.on("error", reject);
      request.end(body);
    });

  it("serves the host page at every path the App navigates to, mounting the library build into the slot", async () => {
    const { gateway } = await setup((_request, response) => response.end());
    for (const route of ["/", "/new-session", "/server/http%3A%2F%2Fx/session/ses_1"]) {
      const response = await fetch(`${gateway.url}${route}`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain('<div id="opencode-slot"></div>');
      expect(html).toContain('import { mount } from "/opencode-app/v9.9.9/embed/opencode-app.js"');
      expect(html).toContain('href="/opencode-app/v9.9.9/embed/opencode-app.css"');
      expect(html).toContain('basePath: base ?? undefined');
      expect(html).toContain('location.pathname.match(/^\\/sandbox\\/[^/]+/)?.[0]');
    }
    const iframe = await (await fetch(`${gateway.url}/?mode=iframe`)).text();
    expect(iframe).toContain('<iframe src="/opencode-app/v9.9.9/"');
  });

  it("serves the App's files and nothing from outside its directory", async () => {
    const { gateway } = await setup((_request, response) => response.end());
    const script = await fetch(`${gateway.url}/opencode-app/v9.9.9/embed/opencode-app.js`);
    expect(script.headers.get("content-type")).toContain("text/javascript");
    expect(await script.text()).toContain("export const mount");
    expect((await fetch(`${gateway.url}/opencode-app/v9.9.9/index.html`)).status).toBe(200);
    // The base itself is the standalone App's page.
    expect(await (await fetch(`${gateway.url}/opencode-app/v9.9.9/`)).text()).toContain("standalone");
    expect((await fetch(`${gateway.url}/opencode-app/v9.9.9/nothing.js`)).status).toBe(404);
    // A separator smuggled into a segment reaches the file handler; the URL parser resolves `%2e%2e/` on its own.
    expect((await fetch(`${gateway.url}/opencode-app/v9.9.9/%2e%2e%2fsecret.txt`)).status).toBe(403);
    expect((await fetch(`${gateway.url}/opencode-app/v9.9.9/..%2fsecret.txt`)).status).toBe(403);
    expect(await (await fetch(`${gateway.url}/opencode-app/v9.9.9/%2e%2e/secret.txt`)).text()).toContain("#opencode-slot");
    expect((await fetch(`${gateway.url}/opencode-app/v9.8.0/embed/opencode-app.js`)).status).toBe(200); // the page
  });

  // The routes a Gateway needs to know to forward anything, in miniature.
  const route = (method, operationId) => ({ [method]: { operationId } });
  const twoRoutes = {
    paths: {
      "/api/info": route("get", "server.info"),
      "/api/session/{sessionID}/prompt": route("post", "session.prompt"),
    },
  };

  it("proxies /api/opencode to the runtime with a fresh ticket per request instead of the browser's headers", async () => {
    const seen = [];
    const { gateway, key } = await setup(
      (request, response) => {
        seen.push({ url: request.url, authorization: request.headers.authorization, cookie: request.headers.cookie });
        response.writeHead(200, { "content-type": "application/json" }).end('{"data":{"ok":true}}');
      },
      twoRoutes,
    );
    const first = await fetch(`${gateway.url}/api/opencode/api/info?x=1`, { headers: { cookie: "session=secret-cookie" } });
    expect(await first.json()).toEqual({ data: { ok: true } });
    await fetch(`${gateway.url}/api/opencode/api/session/ses_1/prompt`, { method: "POST", body: "{}" });
    expect(seen.map((request) => request.url)).toEqual(["/api/info?x=1", "/api/session/ses_1/prompt"]);
    expect(seen.every((request) => request.cookie === undefined)).toBe(true);
    const tokens = seen.map((request) => request.authorization.replace(/^Bearer /, ""));
    expect(seen.map((request) => request.authorization.startsWith("Bearer "))).toEqual([true, true]);
    for (const token of tokens) {
      const [header, payload, signature] = token.split(".");
      expect(verify(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(true);
    }
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(decode(tokens[0])).toMatchObject({ sandboxId: "sbx_1", opencodeSessionId: "any", userId: "usr_1" });
    expect(decode(tokens[1]).opencodeSessionId).toBe("ses_1");
    expect(gateway.policy).toBe("enforced");
    expect(gateway.requests).toEqual([
      { method: "GET", route: "/api/info?x=1", status: 200, policy: "key" },
      { method: "POST", route: "/api/session/ses_1/prompt", status: 200, policy: "key" },
    ]);
  });

  it("signs for \"any\" session a request to the session route that names none, as the App's first call does", async () => {
    // POST /api/session makes a session and GET /api/session lists them: neither carries an id in its path.
    const seen = [];
    const { gateway } = await setup(
      (request, response) => {
        seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization });
        response.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
      },
      // The routes the App's first calls go to: making a session and listing them name none in the path.
      {
        paths: {
          "/api/session": { ...route("post", "session.create"), ...route("get", "session.list") },
          "/api/session/{sessionID}/prompt": route("post", "session.prompt"),
        },
      },
    );
    const made = await fetch(`${gateway.url}/api/opencode/api/session`, { method: "POST", body: "{}" });
    expect(made.status).toBe(200);
    const listed = await fetch(`${gateway.url}/api/opencode/api/session`);
    expect(listed.status).toBe(200);
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(["POST /api/session", "GET /api/session"]);
    for (const request of seen) {
      expect(decode(request.authorization.replace(/^Bearer /, "")).opencodeSessionId).toBe("any");
    }
    expect(gateway.requests.map((request) => `${request.method} ${request.route} ${request.status}`)).toEqual(["POST /api/session 200", "GET /api/session 200"]);
  });

  it("forwards nothing without a route table: it answers 503, and says so, rather than pass a path it cannot sort", async () => {
    const seen = [];
    const { gateway, asked } = await setup((request, response) => {
      seen.push(request.url);
      response.writeHead(200).end("{}");
    });
    // This runtime serves no OpenAPI document (the stand-in answers 404 for it): nothing can be told from anything else.
    expect(gateway.policy).toBe("none");
    for (const [method, path] of [
      ["GET", "/api/info"],
      ["POST", "/api/session/ses_1/prompt"],
      ["GET", "/api/credential"],
      ["GET", "/not-the-api"],
    ]) {
      const response = await fetch(`${gateway.url}/api/opencode${path}`, { method, body: method === "GET" ? undefined : "{}" });
      expect(response.status, `${method} ${path}`).toBe(503);
      expect(await response.json(), `${method} ${path}`).toMatchObject({
        _tag: "ServiceUnavailableError",
        message: expect.stringContaining("has no route table for this runtime"),
      });
    }
    expect(seen).toEqual([]);
    expect(asked).toEqual(["/openapi.json"]);
    expect(gateway.requests.map((request) => `${request.method} ${request.route} ${request.status} ${request.policy}`)).toEqual([
      "GET /api/info 503 unsorted",
      "POST /api/session/ses_1/prompt 503 unsorted",
      "GET /api/credential 503 unsorted",
      "GET /not-the-api 503 unsorted",
    ]);
  });

  it("sends the runtime none of the headers of the hop, and the browser's authorization not at all", async () => {
    const seen = [];
    const { gateway } = await setup(
      (request, response) => {
        seen.push(request.headers);
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      },
      twoRoutes,
    );
    // Sent as written: fetch refuses to carry a connection header it did not write itself.
    const response = await sent(`${gateway.url}/api/opencode/api/info`, {
      headers: {
        // "x-listed" is named by the connection header, and so is of this hop only too.
        connection: "keep-alive, x-listed",
        "x-listed": "1",
        "proxy-authorization": "Basic cHJveHk6c2VjcmV0",
        te: "trailers",
        "x-own": "kept",
      },
    });
    expect(response.status).toBe(200);
    const forwarded = seen.at(-1);
    for (const name of ["keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "cookie", "x-listed"]) {
      expect(forwarded[name], name).toBeUndefined();
    }
    // The Gateway's own connection header belongs to its own hop; what the browser's named is not carried over.
    expect(String(forwarded.connection ?? "")).not.toMatch(/x-listed/);
    expect(forwarded["x-own"]).toBe("kept");
    expect(forwarded.authorization).toMatch(/^Bearer /);
  });

  it("answers a runtime it cannot reach with 502 and a body that names neither the runtime's address nor the error", async () => {
    const parent = tempDir();
    const appDir = path.join(parent, "v9.9.9");
    fs.mkdirSync(path.join(appDir, "embed"), { recursive: true });
    const issuer = createTicketIssuer();
    const lines = [];
    // No runtime answers on that port; the route table is given, as the control plane would hold it.
    const gateway = await startGateway({
      appDir,
      pinId: "v9.9.9",
      runtime: { baseUrl: "http://127.0.0.1:9" },
      ticket: { privateKey: issuer.privateKey, sandboxId: "sbx_1" },
      log: (line) => lines.push(line),
      openapi: twoRoutes,
    });
    servers.push(gateway.close);
    const response = await fetch(`${gateway.url}/api/opencode/api/info`);
    expect(response.status).toBe(502);
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ _tag: "ServiceUnavailableError", message: "the Gateway could not reach the runtime" });
    expect(body).not.toMatch(/127\.0\.0\.1|ECONNREFUSED/);
    // What happened is for the operator's log, with the error itself.
    expect(lines.some((line) => /could not reach the runtime: .*ECONNREFUSED/.test(line))).toBe(true);
    // Recorded as a request the runtime was not reached for: a browser still waiting got no answer.
    expect(gateway.requests).toEqual([{ method: "GET", route: "/api/info", status: 502, policy: "key" }]);
  });

  it("stops asking the runtime once the client has gone away, and records that request as the client's own leaving, not as a runtime it could not reach", async () => {
    let runtimeSawTheEnd;
    const ended = new Promise((resolve) => (runtimeSawTheEnd = resolve));
    const { gateway } = await setup((request) => {
      // The runtime takes its time; the Gateway is to give up on it when the browser does.
      request.socket.on("close", runtimeSawTheEnd);
    }, twoRoutes);
    const controller = new AbortController();
    const asking = fetch(`${gateway.url}/api/opencode/api/info`, { signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    await expect(asking).rejects.toThrow();
    await expect(Promise.race([ended.then(() => "ended"), new Promise((resolve) => setTimeout(() => resolve("still open"), 5_000))])).resolves.toBe("ended");
    // Giving up raises an error on the Gateway's own request to the runtime. Until the thirteenth round
    // that was taken for a runtime that could not be reached: every page the browser left while the App
    // was loading was recorded as a 502, and the browser run's gateway check failed on each of them.
    for (const deadline = Date.now() + 2_000; gateway.requests.length === 0 && Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(gateway.requests).toEqual([{ method: "GET", route: "/api/info", status: 499, policy: "key", dropped: true }]);
  });

  it("answers a file of the App to GET and HEAD only, and none from outside its directory through a link", async () => {
    const { gateway, appDir } = await setup((_request, response) => response.end());
    const base = `${gateway.url}/opencode-app/v9.9.9`;
    expect((await fetch(`${base}/index.html`, { method: "POST" })).status).toBe(405);
    const head = await fetch(`${base}/index.html`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-type")).toContain("text/html");
    expect(await head.text()).toBe("");
    // A link inside the App's directory to a file outside it is not followed, wherever the link really points.
    try {
      fs.symlinkSync(path.join(appDir, "..", "secret.txt"), path.join(appDir, "link.txt"));
    } catch {
      return; // Making a link needs a right this machine does not give; the App build has none.
    }
    const through = await fetch(`${base}/link.txt`);
    expect(through.status).toBe(403);
  });

  it("answers a request it cannot handle with 500 and a body that names no error, and logs the error", async () => {
    const lines = [];
    const parent = tempDir();
    const appDir = path.join(parent, "v9.9.9");
    fs.mkdirSync(appDir, { recursive: true });
    const gateway = await startGateway({
      appDir,
      pinId: "v9.9.9",
      runtime: { baseUrl: "http://127.0.0.1:9" },
      ticket: { privateKey: createTicketIssuer().privateKey, sandboxId: "sbx_1" },
      log: (line) => lines.push(line),
      openapi: twoRoutes,
    });
    servers.push(gateway.close);
    // A path that does not decode: the file handler cannot even name the file.
    const response = await fetch(`${gateway.url}/opencode-app/v9.9.9/%`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ _tag: "UnknownError", message: "the Gateway could not handle the request" });
    expect(lines.some((line) => /failed: URI malformed/.test(line))).toBe(true);
  });

  it("refuses what the protocol note says not to forward, and sorts every other request as the note does", async () => {
    // A runtime's OpenAPI document in miniature: one route of each kind the note distinguishes.
    const route = (method, operationId) => ({ [method]: { operationId } });
    const openapi = {
      paths: {
        "/api/info": route("get", "server.info"),
        "/api/session/active": route("get", "session.active"),
        "/api/session/{sessionID}": { ...route("get", "session.get"), ...route("patch", "session.update") },
        "/api/integration": route("get", "integration.list"),
        "/api/integration/{integrationID}/connect/key": route("post", "integration.connect.key"),
        "/api/pair": route("post", "server.pair"),
        "/api/shell": { ...route("get", "shell.list"), ...route("post", "shell.create") },
        "/api/project/{projectID}": route("patch", "project.update"),
      },
    };
    const seen = [];
    const { gateway } = await setup(
      (request, response) => {
        seen.push(`${request.method} ${request.url}`);
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      },
      openapi,
    );
    const ask = (method, route) =>
      fetch(`${gateway.url}/api/opencode${route}`, { method, body: method === "GET" ? undefined : "{}" });
    expect(gateway.policy).toBe("enforced");

    // Passed: the key route, the specific one over the parameterised one, the read under a refused prefix,
    // and what the control plane decides about (forwarded here, and recorded as such).
    expect((await ask("GET", "/api/info")).status).toBe(200);
    expect((await ask("GET", "/api/session/active")).status).toBe(200);
    expect((await ask("GET", "/api/session/ses_1")).status).toBe(200);
    expect((await ask("GET", "/api/integration?location[directory]=/workspace")).status).toBe(200);
    expect((await ask("POST", "/api/shell")).status).toBe(200);
    expect((await ask("PATCH", "/api/project/prj_1")).status).toBe(200);
    // Refused, with the note's reason, and never asked of the runtime.
    const pair = await ask("POST", "/api/pair");
    expect(pair.status).toBe(403);
    expect(await pair.json()).toMatchObject({ _tag: "ForbiddenError", message: expect.stringContaining("does not forward POST /api/pair") });
    expect((await ask("POST", "/api/integration/github/connect/key")).status).toBe(403);
    expect(seen).toEqual([
      "GET /api/info",
      "GET /api/session/active",
      "GET /api/session/ses_1",
      "GET /api/integration?location[directory]=/workspace",
      "POST /api/shell",
      "PATCH /api/project/prj_1",
    ]);
    const sorted = gateway.requests.map((request) => `${request.method} ${request.route.split("?")[0]} ${request.status} ${request.policy}`);
    expect(sorted).toEqual([
      "GET /api/info 200 key",
      "GET /api/session/active 200 rest",
      "GET /api/session/ses_1 200 key",
      "GET /api/integration 200 rest",
      "POST /api/shell 200 privileged",
      "PATCH /api/project/prj_1 200 privileged",
      "POST /api/pair 403 blocked",
      "POST /api/integration/github/connect/key 403 blocked",
    ]);
    // A path the API does not declare is not forwarded either: answered 404, and recorded as outside the API.
    const unknown = await ask("GET", "/not-the-api");
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ _tag: "NotFoundError", message: expect.stringContaining("does not forward GET /not-the-api") });
    expect(gateway.requests.at(-1).policy).toBe("outside");
    expect(seen).toHaveLength(6);
  });

  it("reads a path as the runtime does before matching it, and forwards what it matched", async () => {
    const route = (method, operationId) => ({ [method]: { operationId } });
    const openapi = {
      paths: {
        "/api/info": route("get", "server.info"),
        "/api/session/{sessionID}": { ...route("get", "session.get"), ...route("patch", "session.update") },
        "/api/fs/read/*": route("get", "fs.read"),
        "/api/credential": route("get", "credential.list"),
      },
    };
    const seen = [];
    const { gateway, key } = await setup(
      (request, response) => {
        seen.push({ url: request.url, authorization: request.headers.authorization });
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      },
      openapi,
    );
    // Sent as written, over a socket: a client of the Gateway may spell a path any way it likes.
    const raw = (method, path) =>
      new Promise((resolve, reject) => {
        const request = http.request(
          { host: "127.0.0.1", port: Number(new URL(gateway.url).port), method, path, headers: { "content-length": 0 } },
          (response) => {
            let body = "";
            response.setEncoding("utf8");
            response.on("data", (part) => (body += part));
            response.on("end", () => resolve({ status: response.statusCode, body }));
          },
        );
        request.on("error", reject);
        request.end();
      });
    const before = gateway.requests.length;

    // The runtime decodes every segment once and ignores repeated and trailing slashes, so each of these
    // would reach `/api/credential`. None does.
    for (const path of ["/api/opencode/api/credential", "/api/opencode/api/%63redential", "/api/opencode//api//credential", "/api/opencode/api/credential/"]) {
      const answer = await raw("GET", path);
      expect(answer.status, path).toBe(403);
      expect(JSON.parse(answer.body).message, path).toContain("does not forward GET");
    }
    expect(gateway.requests.slice(before).every((request) => request.policy === "blocked")).toBe(true);
    // Nothing else is forwarded either. (A `..` segment is resolved before that, as in most proxies: the
    // path `/api/opencode/api/x/../credential` leaves Node's URL parser as the refused route above.) The
    // runtime matches without regard to case, so `/api/CREDENTIAL` is the refused route to it: not spelled
    // as declared, it is not a route here, and is refused as such.
    for (const [path, status] of [
      ["/api/opencode/api/x/../credential", 403],
      ["/api/opencode/api/%2563credential", 404],
      ["/api/opencode/API/CREDENTIAL", 404],
      ["/api/opencode/api/CREDENTIAL", 404],
      ["/api/opencode/api/cre%2Fdential", 404],
      ["/api/opencode/api/not-declared", 404],
    ]) {
      const answer = await raw("GET", path);
      expect(answer.status, path).toBe(status);
    }
    expect(gateway.requests.slice(before).filter((request) => request.policy === "outside")).toHaveLength(5);
    expect(seen).toHaveLength(0);

    // Passed, as the path that was matched: decoded, single slashes, the query where it was.
    for (const [path, url] of [
      ["/api/opencode/api/%73ession/ses_1", "/api/session/ses_1"],
      ["/api/opencode//api/session//ses_1?x=1", "/api/session/ses_1?x=1"],
    ]) {
      expect((await raw("GET", path)).status).toBe(200);
      const sent = seen.at(-1);
      expect(sent.url).toBe(url);
      // The ticket names the session of the path as the runtime will read it.
      const token = sent.authorization.replace(/^Bearer /, "");
      const [header, payload, signature] = token.split(".");
      expect(verify(null, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(true);
      expect(decode(token).opencodeSessionId).toBe("ses_1");
    }
    // A file name of any shape still arrives whole: a space, a question mark, a plus and a non-ASCII letter.
    expect((await raw("GET", "/api/opencode/api/fs/read/workspace/my%20file%3F.txt+a%C3%A4.txt")).status).toBe(200);
    expect(seen.at(-1).url).toBe(`/api/fs/read/workspace/${encodeURIComponent("my file?.txt+aä.txt")}`);
    expect(gateway.requests.filter((request) => request.policy === "key")).toHaveLength(3);
  });

  it("passes an event stream through unchanged, once the route is known", async () => {
    const { gateway } = await setup(
      (_request, response) => {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write('data: {"type":"server.connected"}\n\n');
        response.end();
      },
      { paths: { "/api/event": route("get", "event.stream") } },
    );
    const response = await fetch(`${gateway.url}/api/opencode/api/event`);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect((await response.text()).trim()).toBe('data: {"type":"server.connected"}');
  });

  it("a file name with a line break in it is a file name the declared route covers", async () => {
    const seen = [];
    const { gateway } = await setup(
      (request, response) => {
        seen.push(request.url);
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      },
      { paths: { "/api/fs/read/*": route("get", "fs.read") } },
    );
    // `%0A` decodes to a line break: part of the path, which the trailing `*` of the route is to match.
    const response = await fetch(`${gateway.url}/api/opencode/api/fs/read/workspace/a%0Ab.txt`);
    expect(response.status).toBe(200);
    expect(seen).toEqual(["/api/fs/read/workspace/a%0Ab.txt"]);
  });
});
