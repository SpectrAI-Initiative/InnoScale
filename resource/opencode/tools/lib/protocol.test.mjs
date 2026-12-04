import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { classifyRequest, classifyRoutes, readPath, renderProtocol } from "./protocol.mjs";

// The pinned API as the pin vendors it: every route a Gateway has to decide about.
const openapi = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../upstream/v2.4.3/packages/protocol/openapi.json"), "utf8"),
);
const pin = {
  pinId: "v2.4.3",
  upstream: { tag: "v2.4.3", commit: "4e517ca4987fd57daffef1b47dd16c31c165b114" },
  patchesSeries: "none",
};
const operations = Object.entries(openapi.paths)
  .flatMap(([route, methods]) =>
    Object.keys(methods)
      .filter((method) => ["get", "post", "put", "patch", "delete"].includes(method))
      .map((method) => `${method.toUpperCase()} ${route}`),
  )
  .sort();
const named = (entries) => entries.map((entry) => `${entry.method} ${entry.route}`).sort();

describe("the Gateway's classification of the routes", () => {
  it("puts every route of the pinned API in exactly one of the four lists", () => {
    const classes = classifyRoutes(openapi);
    expect(operations).toHaveLength(195);
    expect(named(Object.values(classes).flat())).toEqual(operations);
    expect(named(classes.key)).toHaveLength(21);
  });

  it("passes what chat, tools and permissions need", () => {
    const key = named(classifyRoutes(openapi).key);
    for (const route of [
      "GET /api/info",
      "GET /api/event",
      "POST /api/session",
      "POST /api/session/{sessionID}/prompt",
      "GET /api/session/{sessionID}/permission",
      "POST /api/session/{sessionID}/permission/{requestID}/reply",
      "GET /api/session/{sessionID}/message",
      "GET /api/provider",
      "GET /api/model",
      "GET /api/fs/read/*",
    ]) {
      expect(key).toContain(route);
    }
  });

  it("refuses the routes that would get around the control plane's credentials or connect the sandbox elsewhere", () => {
    const refused = new Set(named(classifyRoutes(openapi).blocked));
    for (const route of [
      "POST /api/pair",
      "GET /auth/connect/{code}",
      "GET /api/credential",
      "DELETE /api/credential/{credentialID}",
      "POST /api/integration/{integrationID}/connect/oauth",
      "POST /api/experimental/integration/wellknown",
      "POST /api/debug/heap-dump",
      "POST /api/experimental/machine",
      "GET /api/experimental/machine/link",
      "GET /api/experimental/browser/tunnel",
      "PUT /api/experimental/push/settings",
      "POST /api/experimental/space/write",
    ]) {
      expect(refused.has(route), route).toBe(true);
    }
    // The same word in another place is another route: listing the configured integrations is a read.
    expect(refused.has("GET /api/experimental/integration")).toBe(false);
    // Under the refused prefix too: only connecting is refused, not reading what is connected (the App reads
    // the list every time it loads), nor the state of an attempt that cannot be started.
    for (const route of [
      "GET /api/integration",
      "GET /api/integration/{integrationID}",
      "GET /api/integration/{integrationID}/connect/oauth/{attemptID}",
    ]) {
      expect(refused.has(route), route).toBe(false);
    }
  });

  it("leaves the routes that execute or configure outside the agent loop to the control plane", () => {
    const decided = new Set(named(classifyRoutes(openapi).privileged));
    for (const route of [
      "POST /api/shell",
      "DELETE /api/shell/{id}",
      "POST /api/session/{sessionID}/shell",
      "PATCH /api/project/{projectID}",
      "PATCH /api/experimental/config",
      "PATCH /api/permission/saved/{id}",
      "DELETE /api/permission/saved/{id}",
      "POST /api/plugin/check",
      "POST /api/plugin/update",
      "GET /api/pty",
      "GET /api/pty/{ptyID}/connect",
      "PUT /api/experimental/persistent-pty/{ptyID}",
      "POST /api/experimental/session/{sessionID}/terminal",
      "POST /api/experimental/client-mcp/token",
      "PUT /api/experimental/mcp/{server}",
      "POST /api/experimental/mcp/{server}/connect",
      "POST /api/experimental/automation",
      "POST /api/experimental/automation/{automationID}/pause",
      "DELETE /api/experimental/automation/{automationID}",
      "POST /api/experimental/generate/text",
      "POST /api/experimental/generate/video",
      "POST /api/session/{sessionID}/generate",
      "POST /api/websearch",
      "POST /api/experimental/voice/session",
      "PUT /api/session/{sessionID}/environment",
      "POST /api/location/reload",
      "POST /api/vcs/init",
    ]) {
      expect(decided.has(route), route).toBe(true);
    }
    // Only what acts: reading the saved permissions, the MCP servers or the web search providers is a read,
    // and so are the lists and records under the prefixes above.
    for (const route of [
      "GET /api/permission/saved",
      "GET /api/mcp",
      "GET /api/websearch/provider",
      "GET /api/shell",
      "GET /api/shell/{id}",
      "GET /api/shell/{id}/output",
      "GET /api/experimental/automation",
      "GET /api/experimental/automation/{automationID}",
      "GET /api/experimental/session/{sessionID}/terminal",
      "GET /api/experimental/session/{sessionID}/terminal/read",
    ]) {
      expect(decided.has(route), route).toBe(false);
    }
  });

  it("leaves the rest as the App's ordinary routes, with the agent loop in it", () => {
    const rest = new Set(named(classifyRoutes(openapi).rest));
    for (const route of [
      "POST /api/session/{sessionID}/command",
      "POST /api/session/{sessionID}/compact",
      "POST /api/session/{sessionID}/fork",
      "POST /api/experimental/fs/write",
      "GET /api/fs/find",
      "DELETE /api/worktree",
      "POST /api/worktree/refresh",
      "GET /api/vcs/diff",
      "GET /api/integration",
      "GET /api/shell",
      "GET /api/shell/{id}/output",
      "GET /api/experimental/automation",
      "GET /api/experimental/session/{sessionID}/terminal",
    ]) {
      expect(rest.has(route), route).toBe(true);
    }
  });

  // What a browser test saw the official App ask for through the Gateway, every time it loaded (the e2e
  // reports under .build/e2e). None of it may be on the refused list, or the App breaks behind a Gateway that
  // applies this document.
  const appReadsOnLoad = [
    "GET /api/agent",
    "GET /api/command",
    "GET /api/config",
    "GET /api/experimental/automation",
    "GET /api/experimental/flag",
    "GET /api/experimental/job",
    "GET /api/experimental/session/{sessionID}/terminal",
    "GET /api/form",
    "GET /api/integration",
    "GET /api/location",
    "GET /api/mcp",
    "GET /api/mcp/resource",
    "GET /api/model",
    "GET /api/plugin",
    "GET /api/project",
    "GET /api/provider",
    "GET /api/reference",
    "GET /api/session",
    "GET /api/session/active",
    "GET /api/shell",
    "GET /api/skill",
    "GET /api/vcs",
    "GET /api/websearch/provider",
    "GET /api/worktree",
    "POST /api/rpc/{rpcID}/{method}",
    "POST /api/session/{sessionID}/agent",
    "POST /api/session/{sessionID}/model",
    "POST /api/session/{sessionID}/view",
    "POST /api/worktree/refresh",
  ];

  it("refuses nothing that the official App asks for when it loads", () => {
    const classes = classifyRoutes(openapi);
    const refused = new Set(named(classes.blocked));
    const decided = new Set(named(classes.privileged));
    for (const route of appReadsOnLoad) {
      expect(refused.has(route) || decided.has(route), route).toBe(false);
    }
  });

  it("sorts a concrete request the way its route is sorted, the more specific route winning", () => {
    const classes = classifyRoutes(openapi);
    expect(classifyRequest(classes, "GET", "/api/session/active?limit=100")).toBe("rest");
    expect(classifyRequest(classes, "GET", "/api/session/ses_1")).toBe("key");
    expect(classifyRequest(classes, "GET", "/api/fs/read/deep/inside/a.txt")).toBe("key");
    expect(classifyRequest(classes, "GET", "/api/integration?location[directory]=/workspace")).toBe("rest");
    expect(classifyRequest(classes, "POST", "/api/integration/github/connect/key")).toBe("blocked");
    expect(classifyRequest(classes, "POST", "/api/pair")).toBe("blocked");
    expect(classifyRequest(classes, "PATCH", "/api/project/abc")).toBe("privileged");
    // Not the API: static files, the OpenAPI document, the App's page.
    expect(classifyRequest(classes, "GET", "/openapi.json")).toBe("outside");
    expect(classifyRequest(classes, "GET", "/")).toBe("outside");
  });

  it("reads a path as the runtime does, so that a route spelled another way is sorted the same", () => {
    const classes = classifyRoutes(openapi);
    // The runtime decodes every segment once and ignores repeated and trailing slashes: each of these
    // reaches the handler of `/api/credential`, or of `POST /api/pair`.
    for (const route of ["/api/credential", "/api/%63redential", "//api//credential", "/api/credential/"]) {
      expect(classifyRequest(classes, "GET", route), route).toBe("blocked");
    }
    expect(classifyRequest(classes, "POST", "/api/%70air")).toBe("blocked");
    expect(classifyRequest(classes, "PATCH", "/api/%73ession/ses_1")).toBe("key");
    expect(classifyRequest(classes, "GET", "/api/fs/read/deep/a%20b.txt")).toBe("key");
    // What the runtime does not read as one of its routes is not one here either. It does read the case-
    // variants (it matches without regard to case), to the same refused routes: not spelled as declared,
    // they are not forwarded at all, which is the stricter of the two ways to treat them.
    for (const route of ["/api/x/../credential", "/api/./credential", "/api/%2563credential", "/API/CREDENTIAL", "/api/cre%2Fdential", "/api/%zz"]) {
      expect(classifyRequest(classes, "GET", route), route).toBe("outside");
    }
    for (const route of ["/api/CREDENTIAL", "/api/PAIR"]) expect(classifyRequest(classes, "POST", route), route).toBe("outside");
    expect(classifyRequest(classes, "GET", "/api/SESSION/ses_1/message")).toBe("outside");
  });

  it("declares no two routes that differ in case alone, so a route matched as written is the one the runtime runs", () => {
    // The runtime matches what is under /api/ without regard to case: a Gateway that forwards only a
    // declared route spelled as declared relies on that route being the only one of its spelling.
    const folded = new Set();
    for (const entry of Object.values(classifyRoutes(openapi)).flat()) {
      const key = `${entry.method} ${entry.route.toLowerCase()}`;
      expect(folded.has(key), key).toBe(false);
      folded.add(key);
    }
    expect(folded.size).toBe(195);
  });

  it("splits a path the way the runtime does, and says so when it cannot read one", () => {
    expect(readPath("/api/session/ses_1/message?limit=200")).toEqual({
      segments: ["api", "session", "ses_1", "message"],
      pathname: "/api/session/ses_1/message",
      search: "?limit=200",
    });
    expect(readPath("//api//fs/read/a%20b.txt/").pathname).toBe("/api/fs/read/a b.txt");
    // A decoded slash is a character of its segment, not a separator: kept apart from the ones around it.
    expect(readPath("/api/session/a%2Fb?x=1")).toEqual({ segments: ["api", "session", "a/b"], pathname: "/api/session/a%2Fb", search: "?x=1" });
    expect(readPath("/")).toEqual({ segments: [], pathname: "/", search: "" });
    expect(readPath("/api/x/../credential")).toBeUndefined();
    expect(readPath("/api/%2e/credential")).toBeUndefined();
    expect(readPath("/api/%zz")).toBeUndefined();
  });
});

describe("the protocol note", () => {
  const text = renderProtocol({ pin, version: "2.4.3", openapi, generatedAt: "2026-12-03T00:00:00.000Z" });

  it("counts the pinned API and classifies all of its routes, listing each in the appendix", () => {
    expect(text).toContain("该 pin 的 API 共 195 个接口");
    // The three decisions the Gateway makes about everything else.
    for (const heading of ["### 不应转发", "### 转发前需要控制面决定", "### 其余：App 的普通路由"]) {
      expect(text).toContain(heading);
    }
    for (const operation of operations) {
      const [method, route] = operation.split(" ");
      expect(text, operation).toContain(`| ${method} | \`${route}\` |`);
    }
  });

  it("shows for every refused prefix which methods, a reason and a count of the routes, none of them zero", () => {
    const table = text.slice(text.indexOf("### 不应转发"), text.indexOf("### 转发前需要控制面决定"));
    const rows = table.split("\n").filter((line) => line.startsWith("| `/"));
    expect(rows.length).toBe(10);
    for (const row of rows) {
      // The columns name the methods refused, the reason, and the routes that is.
      expect(row).toMatch(/\` \| (?:全部|[A-Z, ]+) \| [^|]+ \| (?:[A-Z, ]+ )?\((\d+)\) \|$/);
      expect(Number.parseInt(/\((\d+)\) \|$/.exec(row)[1], 10)).toBeGreaterThan(0);
    }
    // Connecting an integration is refused; reading the list is the App's own.
    expect(table).toContain("| `/api/integration` | POST, PUT, PATCH, DELETE |");
  });

  it("says what the runtime itself refuses, and what it does not tell a client", () => {
    for (const phrase of [
      "运行时自己挡住的",
      "`POST /api/experimental/fs/write` 的 `path` 指向工作区之外",
      "提示词的 `files[].uri` 指向工作区之外的 `file:` URL",
      "位置在围栏之外的会话",
      "`POST /api/worktree` 的 `name` 带 `..`",
      "`PATCH /api/project/{id}` 把项目的规范目录",
      "`POST /api/pair`、`/auth/connect/{code}`（配对）",
      "`403 ForbiddenError`，不发配对码",
      "`GET /api/info`",
      "不带运行时自己的主机名和监听地址",
      "只有内置的 `opencode.goal` 登记了一个",
      // How a Gateway is to read a path, and why. (The encoded spelling is built here: read as text, it is
      // one letter from looking like another spelling of the same route.)
      "**不分大小写**",
      `\`${["/api", `%${Buffer.from("c").toString("hex")}redential`].join("/")}\`、\`/api//credential\`、\`/api/CREDENTIAL\` 到了运行时都是 \`/api/credential\``,
      "`POST /api/PAIR` 就是配对",
      "**按原样、区分大小写**地与本 pin 声明的接口逐字比对",
      "转发规范化后的那个路径",
    ]) {
      expect(text).toContain(phrase);
    }
  });
});
