import http from "node:http";
import https from "node:https";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { GATEWAY } from "../contract";
import type { RuntimeTarget } from "../deps";

export type Headers = Record<string, string | string[]>;

/** Headers that belong to one connection and are never carried to the other side. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** The browser's own headers: whoever asks the runtime speaks for itself. */
export const CLIENT_ONLY = [
  "host",
  "content-length",
  "cookie",
  "authorization",
  "expect",
  GATEWAY.sessionHeader,
  "x-opencode-directory",
];

/** Largest upstream body the control plane reads itself (a session info document). */
export const READ_LIMIT = 1024 * 1024;

function namedByConnection(headers: IncomingHttpHeaders): string[] {
  const value = headers.connection;
  const text = Array.isArray(value) ? value.join(",") : value ?? "";
  return text
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/** Copies headers minus the hop-by-hop ones and those named in `skip`. */
export function carryOver(headers: IncomingHttpHeaders, skip: string[]): Headers {
  const dropped = new Set([...HOP_BY_HOP, ...skip, ...namedByConnection(headers)]);
  const carried: Headers = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || dropped.has(name)) continue;
    carried[name] = value;
  }
  return carried;
}

/** The runtime's credentials; the user name is fixed upstream. */
export function basicAuth(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
}

export function send(target: URL, method: string, headers: Headers, body?: Buffer): http.ClientRequest {
  const transport = target.protocol === "https:" ? https : http;
  const outgoing = body ? { ...headers, "content-length": String(body.length) } : headers;
  // Disable Node's default keep-alive pool for plain HTTP sandbox traffic so
  // recycled container IPs never hit stale sockets (`ECONNRESET` / socket hang up).
  const request = transport.request(target, {
    method,
    headers: outgoing,
    agent: target.protocol === "http:" ? false : undefined,
  });
  request.end(body);
  return request;
}

export function arrived(request: http.ClientRequest): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    request.on("response", resolve);
    request.on("error", reject);
  });
}

/**
 * Sends a request whose answer the control plane reads itself. Not being able
 * to ask the runtime is not an answer about anything, so it is reported as
 * `RuntimeUnreachable` rather than turned into a decision about a session.
 */
export async function ask(target: URL, method: string, headers: Headers, body?: Buffer): Promise<IncomingMessage> {
  try {
    return await arrived(send(target, method, headers, body));
  } catch (error) {
    throw new RuntimeUnreachable(error);
  }
}

/** The whole body, or null when it is cut short or larger than `limit`. */
export function readBody(response: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (body: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(body);
    };
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        response.destroy();
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    response.on("end", () => finish(Buffer.concat(chunks)));
    response.on("error", () => finish(null));
    response.on("close", () => {
      if (!response.complete) finish(null);
    });
  });
}

export function jsonObject(body: Buffer | undefined): Record<string, unknown> | null {
  if (body === undefined || body.length === 0) return {};
  try {
    const value: unknown = JSON.parse(body.toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The id of a session the runtime reports it created. */
export function createdSessionId(body: Buffer): string | null {
  const json = jsonObject(body);
  const id = json && (json.data as { id?: unknown } | undefined)?.id;
  return typeof id === "string" ? id : null;
}

/** The value when it is a JSON object, otherwise an empty one. */
export function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

/** The runtime could not be asked; distinct from it answering about a session. */
export class RuntimeUnreachable extends Error {
  constructor(cause: unknown, what = "for a session lookup") {
    super(`runtime could not be reached ${what}`);
    this.cause = cause;
  }
}

/**
 * The upstream URL of one OpenCode route, pinned to `directory` exactly as
 * every request through the Gateway is: the browser's query string without
 * its auth token, plus the binding's `location[directory]`.
 */
export function targetFor(runtime: RuntimeTarget, path: string, directory: string, search = ""): URL {
  const target = new URL(runtime.baseUrl);
  target.pathname = path;
  const query = new URLSearchParams(search);
  query.delete("auth_token");
  query.set("location[directory]", directory);
  target.search = query.toString();
  return target;
}

/**
 * Headers of a request the control plane makes to the runtime on its own
 * behalf (not forwarding a browser request): the runtime's credentials and
 * directory, and nothing compressed, because the answer is read here.
 */
export function ownHeaders(runtime: RuntimeTarget, directory: string): Headers {
  const headers: Headers = { accept: "application/json", "accept-encoding": "identity" };
  headers["x-opencode-directory"] = encodeURIComponent(directory);
  for (const [name, value] of Object.entries(runtime.extraHeaders ?? {})) headers[name] = value;
  if (runtime.password) headers["authorization"] = basicAuth(runtime.password);
  return headers;
}
