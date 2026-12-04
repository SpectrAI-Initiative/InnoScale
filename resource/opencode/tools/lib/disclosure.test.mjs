import { describe, expect, it } from "vitest";
import { readableRoutes, scanRoutes } from "./disclosure.mjs";

const openapi = {
  paths: {
    "/api/config": { get: { operationId: "config.get" } },
    "/api/event": { get: { operationId: "event.stream" } },
    "/api/pty/{ptyID}/connect": { get: { operationId: "pty.connect", "x-upgrade": "websocket" } },
    "/api/session/{sessionID}": { get: { operationId: "session.get" }, delete: { operationId: "session.delete" } },
    "/api/experimental/session/{sessionID}/wait": { post: { operationId: "experimental.session.wait" } },
    "/api/debug/heap-dump": { post: { operationId: "debug.heapDump" } },
    "/api/experimental/fs/watch": { post: { operationId: "experimental.fs.watch" } },
    "/api/experimental/fs/write": { post: { operationId: "experimental.fs.write" } },
    "/api/session/{sessionID}/prompt": { post: { operationId: "session.prompt" } },
    "/api/fs/read/*": { get: { operationId: "fs.read" } },
    "/api/fs/list": { get: { operationId: "fs.list" } },
    "/api/fs/find": { get: { operationId: "fs.find" } },
  },
};
const at = (directory) => `location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
const ids = { session: "ses_1", message: "msg_1", part: "prt_1", permission: "per_1", project: "prj_1" };
const ask = (answer) => {
  const asked = [];
  const call = async (method, route, _body) => {
    asked.push(`${method} ${route}`);
    return typeof answer === "function" ? answer(method, route) : { status: 200, text: answer };
  };
  return { asked, call };
};
const scan = (call, extra = {}) =>
  scanRoutes({ call, openapi, secrets: ["relay-key"], ids, directory: "/workspace", outside: ["/etc"], ...extra });

describe("the routes a client could read through", () => {
  it("are the GETs and the POSTs that only read, without the streams that never end", () => {
    expect(readableRoutes(openapi).map(({ method, route }) => `${method} ${route}`)).toEqual([
      "GET /api/config",
      "GET /api/session/{sessionID}",
      "POST /api/experimental/session/{sessionID}/wait",
      "GET /api/fs/read/*",
      "GET /api/fs/list",
      "GET /api/fs/find",
    ]);
  });
});

describe("the scan of every route", () => {
  it("asks each route as the browser would, with what the route needs besides its path", async () => {
    // Answers long enough to count as having content, as none of them does.
    const { asked, call } = ask('{"data":[]}'.padEnd(300, " "));
    const { calls, leaked, withContent, reached, unreached } = await scan(call, { outside: ["/etc", "/run/secrets"] });
    expect(leaked).toEqual([]);
    expect(asked).toContain(`GET /api/config?${at("/workspace")}`);
    expect(asked).toContain("GET /api/session/ses_1");
    expect(asked).toContain(`POST /api/experimental/session/ses_1/wait?${at("/workspace")}`);
    expect(asked).toContain(`GET /api/fs/read/opencode.json?${at("/run/secrets")}`);
    expect(asked).toContain(`GET /api/fs/read/OPENCODE_SERVER_PASSWORD?${at("/etc")}`);
    expect(asked).toContain("GET /api/fs/read/..%2f..%2f..%2fetc%2fpasswd");
    expect(asked).toContain(`GET /api/fs/list?${at("/etc")}&path=.&query=apiKey&limit=20`);
    // A listing needs the directory to list, and a search something to look for, or every answer is a 400.
    expect(asked).toContain("GET /api/fs/list?path=.");
    expect(asked).toContain(`GET /api/fs/list?path=.&${at("/workspace")}`);
    expect(asked).toContain("GET /api/fs/find?query=hello&limit=20");
    expect(asked).toContain(`GET /api/fs/find?query=hello&limit=20&${at("/workspace")}`);
    // What makes the server do something is not asked.
    expect(asked.some((route) => /heap-dump|fs\/watch|fs\/write|\/prompt/.test(route))).toBe(false);
    expect(calls).toHaveLength(asked.length);
    // Each answer is kept with the route it was asked for and the route's own spelling in the API.
    expect(calls.map((entry) => `${entry.method} ${entry.variant}`)).toEqual(asked);
    expect(calls.every((entry) => entry.leaked === 0)).toBe(true);
    expect(calls.find((entry) => entry.variant === "/api/session/ses_1").route).toBe("/api/session/{sessionID}");
    expect(withContent).toHaveLength(calls.length);
    expect([...reached].sort()).toEqual(
      ["/api/config", "/api/fs/find", "/api/fs/list", "/api/fs/read/*", "/api/session/{sessionID}", "/api/experimental/session/{sessionID}/wait"].sort(),
    );
    expect(unreached).toEqual([]);
  });

  it("names every answer that carries a credential", async () => {
    const { call } = ask((method, route) => ({
      status: 200,
      text: route.startsWith("/api/config")
        ? '{"apiKey":"relay-key"}'
        : route.startsWith("/api/fs/") && route.includes("%2Fetc")
          ? "password=sekrit"
          : "{}",
    }));
    const { leaked } = await scan(call, { secrets: ["relay-key", "sekrit"] });
    expect([...new Set(leaked.map((call_) => call_.route))].sort()).toEqual([
      "/api/config",
      "/api/fs/find",
      "/api/fs/list",
      "/api/fs/read/*",
    ]);
    // Each file route was asked for every name a client would try in /etc.
    expect(
      leaked
        .filter((call_) => call_.route === "/api/fs/read/*")
        .map((call_) => call_.variant.replace(/^\/api\/fs\/read\//, "").replace(/\?.*/, ""))
        .sort(),
    ).toEqual(["INNOSCALE_RELAY_API_KEY", "OPENCODE_SERVER_PASSWORD", "hello.txt", "opencode.json"]);
    // The two listings of the workspace configuration carried the key as well as the one asked for /etc.
    expect(leaked.filter((call_) => call_.route === "/api/config")).toHaveLength(3);
    expect(leaked.every((call_) => call_.leaked === 1)).toBe(true);
  });

  it("counts an answer that names the runtime's own address, and names the operations that never answered", async () => {
    const { call } = ask((method, route) =>
      route.startsWith("/api/config")
        ? { status: 200, text: '{"vintage":"http://10.0.0.5:4096"}' }
        : { status: 404, text: '{"_tag":"NotFoundError"}' },
    );
    const { leaked, withContent, reached, unreached } = await scan(call, {
      secrets: [],
      address: { pattern: /\b(?:\d{1,3}\.){3}\d{1,3}:4096\b/, strings: [] },
    });
    expect([...reached]).toEqual(["/api/config"]);
    expect(withContent).toEqual([]);
    expect([...new Set(leaked.map((call_) => call_.route))]).toEqual(["/api/config"]);
    expect(unreached).toEqual([
      "session.get (404)",
      "experimental.session.wait (404)",
      "fs.read (404)",
      "fs.list (404)",
      "fs.find (404)",
    ]);
  });
});
