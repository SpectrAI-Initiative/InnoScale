/**
 * Route policy of the Gateway, as pure functions of the method and the
 * normalised upstream path. Everything here is about OpenCode 2.4.3's routes.
 *
 * The route list of a pin comes from its binary (`strings opencode | grep
 * '"/api/'`); on a pin change, diff it against the previous pin and decide
 * every new route here. Unknown routes pass, so a missed one is open.
 */

export type RouteDecision =
  /** Forwarded as it is. */
  | { kind: "pass" }
  | { kind: "denied" }
  /** The path names a runtime session: it must belong to the binding. */
  | { kind: "session"; sessionId: string }
  /** `POST /api/session`: the created session is recorded. */
  | { kind: "create" }
  /** `POST /api/session/:id/fork`: the fork is recorded like a created session. */
  | { kind: "fork"; sessionId: string }
  /** `POST /api/experimental/session/import`. */
  | { kind: "import" }
  /** `POST /api/session/:id/move`: its body carries a new directory, which is pinned back. */
  | { kind: "move"; sessionId: string }
  /** `PATCH /api/session/:id`: its body may replace the session's permission rules. */
  | { kind: "update"; sessionId: string }
  /** `DELETE /api/session/:id`: a deleted session is forgotten. */
  | { kind: "delete"; sessionId: string };

/**
 * Refused for every method. The first group would let the browser read or
 * change secrets and configuration; the second runs commands or writes files
 * without going through the runtime's permission system, or is plumbing the
 * Gateway does not support (WebSocket terminals).
 */
const DENIED_PREFIXES = [
  "/api/credential",
  "/api/config",
  "/api/debug",
  "/api/pair",
  "/api/shell",
  "/api/pty",
  "/api/experimental/persistent-pty",
  "/api/rpc",
  // New in 2.4.3. A tunnel from the runtime's browser out, linking other
  // machines, syncing a cloud "space", and push devices all reach outside the
  // sandbox or register external endpoints; none is part of the product.
  "/api/experimental/browser",
  "/api/experimental/machine",
  "/api/experimental/space",
  "/api/experimental/push",
];

/**
 * Refused for every write method; reads stay allowed so the App can show the
 * state. New in 2.4.3: automations run agent turns outside a user's turn (and
 * outside billing), flags switch runtime features, generate/* calls models
 * outside a session, and v2 instructions/skills change the agent's prompt.
 */
const DENIED_WRITE_PREFIXES = [
  "/api/experimental/automation",
  "/api/experimental/flag",
  "/api/experimental/generate",
  "/api/v2/instructions",
  "/api/v2/skills",
];

/** Refused for one method; reading is allowed where the route has a read side. */
const DENIED_METHOD_AND_PREFIX: Array<[method: string, prefix: string]> = [
  ["PATCH", "/api/experimental/config"],
  ["POST", "/api/plugin/update"],
  ["POST", "/api/experimental/fs/write"],
  ["POST", "/api/location/reload"],
  ["POST", "/api/experimental/migration/v1"],
  ["POST", "/api/experimental/integration/wellknown"],
];

/** Adding, changing, connecting or disconnecting MCP servers; their status stays readable. */
const MCP_PREFIX = "/api/experimental/mcp";

/** Connecting third-party accounts stores their credentials in the runtime. */
const CONNECT_PREFIX = /^\/api\/integration\/[^/]+\/connect(\/|$)/;

function isWrite(method: string): boolean {
  return method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

// Case-insensitive like the runtime's router. `/api/experimental/voice/session`
// alone creates a voice session and names none, so it does not match.
const SESSION_PATH = /^\/api\/session\/([^/]+)(\/.*)?$/i;
const NESTED_SESSION_PATH =
  /^\/api\/(?:experimental\/session|experimental\/voice\/session)\/([^/]+)(\/.*)?$/i;

/**
 * Decodes the path and resolves `.`/`..` segments, repeated and trailing
 * slashes, so a route cannot be spelled around the rules ( `%61pi/config`,
 * `/api//config`, `/api/x/../config` ). Null when the path is malformed.
 */
export function normalizeUpstreamPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;

  const segments: string[] = [];
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

/** Canonical percent-encoding of a normalised path, the form that is forwarded. */
export function encodePath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function classifyRequest(method: string, upstreamPath: string): RouteDecision {
  // The runtime matches its routes without regard to case (verified on 2.1.4
  // and 2.4.3: GET /api/SESSION answers like /api/session), so every rule is judged on the
  // lower-cased route. Session ids keep their case: they are captured below
  // from the path as it came.
  const route = upstreamPath.toLowerCase();

  if (DENIED_PREFIXES.some((prefix) => matchesPrefix(route, prefix))) {
    return { kind: "denied" };
  }
  if (
    isWrite(method) &&
    DENIED_METHOD_AND_PREFIX.some(([denied, prefix]) => method === denied && matchesPrefix(route, prefix))
  ) {
    return { kind: "denied" };
  }
  if (isWrite(method) && DENIED_WRITE_PREFIXES.some((prefix) => matchesPrefix(route, prefix))) {
    return { kind: "denied" };
  }
  if (isWrite(method) && matchesPrefix(route, MCP_PREFIX)) {
    return { kind: "denied" };
  }
  if (CONNECT_PREFIX.test(route)) {
    return { kind: "denied" };
  }

  if (route === "/api/session") {
    return method === "POST" ? { kind: "create" } : { kind: "pass" };
  }
  if (route === "/api/session/active") return { kind: "pass" };
  if (route === "/api/experimental/session/import") {
    return method === "POST" ? { kind: "import" } : { kind: "pass" };
  }

  const session = SESSION_PATH.exec(upstreamPath);
  if (session) {
    const sessionId = session[1];
    const rest = session[2]?.toLowerCase() ?? "";
    if (method === "POST" && rest === "/fork") return { kind: "fork", sessionId };
    if (method === "POST" && rest === "/move") return { kind: "move", sessionId };
    if (method === "PATCH" && rest === "") return { kind: "update", sessionId };
    if (method === "DELETE" && rest === "") return { kind: "delete", sessionId };
    return { kind: "session", sessionId };
  }

  const nested = NESTED_SESSION_PATH.exec(upstreamPath);
  if (nested && nested[1].toLowerCase() !== "stats") return { kind: "session", sessionId: nested[1] };

  return { kind: "pass" };
}

/** One OpenCode permission rule, as sent on the wire. */
export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/**
 * The forced rules go last. OpenCode evaluates agent rules, then session
 * rules, then saved "always allow" rules, and the last matching rule wins;
 * a `deny` among the first two wins outright. So nothing the app sends, and
 * no "always allow" the user clicks later, can lift these.
 */
export function forcedDenyRules(actions: string[]): PermissionRule[] {
  return actions.map((action) => ({ action, resource: "*", effect: "deny" }));
}

/** Appends the forced rules to a ruleset the app sent, or starts one when it sent none. */
export function withForcedRules(rules: unknown, forced: PermissionRule[]): unknown {
  return [...(Array.isArray(rules) ? rules : []), ...forced];
}
