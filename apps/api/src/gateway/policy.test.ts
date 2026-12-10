import { describe, expect, it } from "vitest";
import {
  classifyRequest,
  encodePath,
  forcedDenyRules,
  normalizeUpstreamPath,
  withForcedRules,
} from "./policy";

function classified(method: string, rawPath: string) {
  const path = normalizeUpstreamPath(rawPath);
  if (path === null) return { kind: "malformed" as const };
  return classifyRequest(method, path);
}

describe("normalizeUpstreamPath", () => {
  it("leaves a plain route alone", () => {
    expect(normalizeUpstreamPath("/api/session/ses_1/message")).toBe("/api/session/ses_1/message");
  });

  it("decodes, resolves dot segments and folds repeated or trailing slashes", () => {
    expect(normalizeUpstreamPath("/%61pi/config")).toBe("/api/config");
    expect(normalizeUpstreamPath("/api/x/../config")).toBe("/api/config");
    expect(normalizeUpstreamPath("/api//config")).toBe("/api/config");
    expect(normalizeUpstreamPath("/api/config/")).toBe("/api/config");
    expect(normalizeUpstreamPath("/api/session/%2E%2E/credential")).toBe("/api/credential");
  });

  it("rejects a malformed escape and a null byte", () => {
    expect(normalizeUpstreamPath("/api/%zz")).toBeNull();
    expect(normalizeUpstreamPath("/api/%00config")).toBeNull();
  });

  it("round-trips a file path through encodePath", () => {
    const path = normalizeUpstreamPath("/api/fs/read/research/a b/文档.txt");
    expect(normalizeUpstreamPath(encodePath(path!))).toBe(path);
  });
});

describe("classifyRequest", () => {
  const refused: Array<[string, string]> = [
    ["GET", "/api/credential"],
    ["POST", "/api/credential/x/activate"],
    ["DELETE", "/api/credential/x"],
    ["GET", "/api/config"],
    ["GET", "/api/config/shell"],
    ["PATCH", "/api/experimental/config"],
    ["POST", "/api/plugin/update"],
    ["POST", "/api/experimental/fs/write"],
    ["POST", "/api/location/reload"],
    ["POST", "/api/experimental/migration/v1"],
    ["POST", "/api/experimental/integration/wellknown"],
    ["GET", "/api/debug/location"],
    ["DELETE", "/api/debug/location"],
    ["GET", "/api/debug/heap-dump"],
    ["POST", "/api/pair"],
    ["POST", "/api/shell"],
    ["GET", "/api/shell/abc/output"],
    ["POST", "/api/pty"],
    ["DELETE", "/api/pty/abc"],
    ["POST", "/api/experimental/persistent-pty/handoff"],
    ["POST", "/api/rpc/a/b"],
    ["PUT", "/api/experimental/mcp/github"],
    ["DELETE", "/api/experimental/mcp/github"],
    ["POST", "/api/experimental/mcp/github/connect"],
    ["POST", "/api/experimental/mcp/github/disconnect"],
    ["POST", "/api/integration/1/connect/oauth"],
    ["DELETE", "/api/integration/1/connect/oauth/2"],
    // New routes in 2.4.3
    ["GET", "/api/experimental/browser/tunnel"],
    ["POST", "/api/experimental/browser/tunnel"],
    ["POST", "/api/experimental/machine/link"],
    ["GET", "/api/experimental/machine"],
    ["DELETE", "/api/experimental/machine/laptop"],
    ["POST", "/api/experimental/space/sync"],
    ["POST", "/api/experimental/space/write"],
    ["GET", "/api/experimental/space/subscribe"],
    ["POST", "/api/experimental/push/device/d1"],
    ["PUT", "/api/experimental/push/settings"],
    ["POST", "/api/experimental/push/device/d1/session/s1"],
    ["POST", "/api/experimental/automation"],
    ["POST", "/api/experimental/automation/a1/resume"],
    ["DELETE", "/api/experimental/automation/a1"],
    ["PUT", "/api/experimental/flag"],
    ["POST", "/api/experimental/generate/video"],
    ["POST", "/api/experimental/generate/image"],
    ["PUT", "/api/v2/instructions"],
    ["POST", "/api/v2/skills"],
    ["GET", "/api/EXPERIMENTAL/Machine/link"],
  ];

  const allowed: Array<[string, string]> = [
    ["GET", "/api/event"],
    ["GET", "/api/info"],
    ["GET", "/api/experimental/mcp/github"],
    ["GET", "/api/mcp"],
    ["GET", "/api/integration"],
    ["GET", "/api/vcs/status"],
    ["POST", "/api/vcs/init"],
    ["GET", "/api/session"],
    ["GET", "/api/session/active"],
    ["GET", "/api/experimental/session/stats"],
    ["GET", "/api/experimental/session/import"],
    ["GET", "/api/fs/read/research"],
    ["GET", "/%61pi/session"],
    ["GET", "/api/x/../session"],
    // New routes in 2.4.3 that stay readable or are session-scoped work
    ["GET", "/api/health"],
    ["GET", "/api/experimental/automation"],
    ["GET", "/api/experimental/flag"],
    ["GET", "/api/experimental/generate/video/v1"],
    ["GET", "/api/v2/instructions"],
    ["GET", "/api/v2/skills"],
    ["GET", "/api/experimental/usage/limits"],
    ["GET", "/api/event-watches"],
    ["GET", "/api/plugin/gui"],
  ];

  it.each(refused)("refuses %s %s", (method, path) => {
    expect(classified(method, path)).toEqual({ kind: "denied" });
  });

  it.each(allowed)("passes %s %s", (method, path) => {
    expect(classified(method, path)).toEqual({ kind: "pass" });
  });

  it("is not fooled by the spelling of a refused route", () => {
    expect(classified("GET", "/%61pi/config")).toEqual({ kind: "denied" });
    expect(classified("GET", "/api//credential")).toEqual({ kind: "denied" });
    expect(classified("GET", "/api/x/./../config/")).toEqual({ kind: "denied" });
    expect(classified("PATCH", "/api/experimental/config/")).toEqual({ kind: "denied" });
  });

  // The runtime matches routes without regard to case (seen on 2.4.3:
  // GET /api/INFO answers like /api/info), so the rules must not be stricter.
  it("is not fooled by the case of a refused route", () => {
    expect(classified("GET", "/API/CONFIG")).toEqual({ kind: "denied" });
    expect(classified("GET", "/Api/Credential")).toEqual({ kind: "denied" });
    expect(classified("PATCH", "/api/Experimental/Config")).toEqual({ kind: "denied" });
    expect(classified("PUT", "/API/EXPERIMENTAL/MCP/github")).toEqual({ kind: "denied" });
    expect(classified("POST", "/API/Integration/1/Connect/OAuth")).toEqual({ kind: "denied" });
    expect(classified("POST", "/Api/Shell")).toEqual({ kind: "denied" });
  });

  it("treats a differently cased allowed route as the same route, and keeps the case of session ids", () => {
    expect(classified("GET", "/API/SESSION")).toEqual({ kind: "pass" });
    expect(classified("POST", "/API/Session")).toEqual({ kind: "create" });
    expect(classified("GET", "/api/Session/Active")).toEqual({ kind: "pass" });
    expect(classified("POST", "/api/experimental/Session/Import")).toEqual({ kind: "import" });
    expect(classified("GET", "/API/Experimental/Session/Stats")).toEqual({ kind: "pass" });
    expect(classified("POST", "/api/session/ses_ABC/Fork")).toEqual({ kind: "fork", sessionId: "ses_ABC" });
    expect(classified("GET", "/api/Session/ses_ABC/Message")).toEqual({ kind: "session", sessionId: "ses_ABC" });
    expect(classified("GET", "/API/FS/read/Dir/File.TXT")).toEqual({ kind: "pass" });
  });

  it.each([
    ["POST", "/api/session", { kind: "create" }],
    ["POST", "/api/session/ses_1/fork", { kind: "fork", sessionId: "ses_1" }],
    ["POST", "/api/session/ses_1/move", { kind: "move", sessionId: "ses_1" }],
    ["PATCH", "/api/session/ses_1", { kind: "update", sessionId: "ses_1" }],
    ["DELETE", "/api/session/ses_1", { kind: "delete", sessionId: "ses_1" }],
    ["GET", "/api/session/ses_1", { kind: "session", sessionId: "ses_1" }],
    ["GET", "/api/session/ses_1/message", { kind: "session", sessionId: "ses_1" }],
    ["POST", "/api/session/ses_1/prompt", { kind: "session", sessionId: "ses_1" }],
    ["POST", "/api/session/ses_1/permission/per_1/reply", { kind: "session", sessionId: "ses_1" }],
    ["GET", "/api/experimental/session/ses_1/export", { kind: "session", sessionId: "ses_1" }],
    ["GET", "/api/experimental/session/ses_1/log", { kind: "session", sessionId: "ses_1" }],
    ["POST", "/api/experimental/voice/session/ses_1/instructions", { kind: "session", sessionId: "ses_1" }],
    ["POST", "/api/experimental/session/import", { kind: "import" }],
  ] as const)("names the runtime session of %s %s", (method, path, expected) => {
    expect(classified(method, path)).toEqual(expected);
  });

  it("does not take the literal children of /api/session for session ids", () => {
    expect(classified("GET", "/api/session/active")).toEqual({ kind: "pass" });
  });
});

describe("forced rules", () => {
  const clientRule = { action: "*", resource: "*", effect: "allow" as const };

  it("becomes one deny rule per action", () => {
    expect(forcedDenyRules(["shell", "webfetch"])).toEqual([
      { action: "shell", resource: "*", effect: "deny" },
      { action: "webfetch", resource: "*", effect: "deny" },
    ]);
  });

  it("is appended after the app's rules, where the last matching rule wins", () => {
    const forced = forcedDenyRules(["shell"]);

    expect(withForcedRules([clientRule], forced)).toEqual([clientRule, forced[0]]);
    expect(withForcedRules(undefined, forced)).toEqual(forced);
    expect(withForcedRules("not a list", forced)).toEqual(forced);
  });
});
