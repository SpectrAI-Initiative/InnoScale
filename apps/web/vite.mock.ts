import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Plugin, ViteDevServer } from "vite";
import { ensureStandIn, standInDir } from "./mock-app/build.mjs";
import { createMockApi } from "./src/api/mock/handler";
import {
  MOCK_APP_COOKIE,
  MOCK_SCENARIO_COOKIE,
  parseMockAppFormat,
  parseMockScenario,
  type MockAppFormat,
  type MockScenario,
} from "./src/api/mock/scenarios";
import { decodeLenient } from "./src/api/mock/url";
import type { MockRequest, MockResponse } from "./src/api/mock/types";

const APP_PREFIX = "/opencode-app/";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(";") ?? []) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeLenient(rest.join("="));
  }
  return undefined;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of request) chunks.push(chunk as Buffer);
  } catch {
    // The browser went away before it finished sending; there is no body to read.
    return "";
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJson(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isMockedPath(pathname: string): boolean {
  return pathname.startsWith("/api/") || pathname.startsWith(APP_PREFIX);
}

function plainText(response: ServerResponse, status: number, message: string): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "text/plain; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(message);
}

function cookie(name: string, value: string): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax`;
}

export interface MockApiOptions {
  scenario?: MockScenario;
  /** Which stand-in App build new browsers get; `?app=module|iframe` overrides it per browser. */
  appFormat?: MockAppFormat;
}

/**
 * Serves the mock control plane from the Vite dev server (VITE_API_MOCK=1).
 * It answers `/api/*` and `/opencode-app/*` before the proxy, including
 * navigations such as `/api/auth/oidc/start`, so sign-in can be rehearsed
 * without Keycloak. Never loaded for `vite build`.
 *
 * `?mock=<scenario>` and `?app=<format>` on any page switch the scenario and
 * the stand-in App format for this browser, so every Agent state can be shown
 * without restarting the dev server.
 */
export function innoscaleMockApi(options: MockApiOptions): Plugin {
  const respond = createMockResponder(options);
  return {
    name: "innoscale-mock-api",
    apply: "serve",
    configureServer(server: ViteDevServer) {
      server.middlewares.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
        // connect neither awaits nor catches this promise, and Node ends the process on an unhandled
        // rejection: anything that throws here has to be answered, or the dev server goes down with it.
        respond(request, response, next).catch((error: unknown) => {
          if (response.headersSent) {
            response.destroy();
            return;
          }
          plainText(
            response,
            500,
            `The mock API failed on ${request.method} ${request.url}:\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
          );
        });
      });
    },
  };
}

/** One mock server's state and the function that answers its requests. */
function createMockResponder(options: MockApiOptions) {
  let current: { scenario: MockScenario; appFormat: MockAppFormat } = {
    scenario: parseMockScenario(options.scenario),
    appFormat: parseMockAppFormat(options.appFormat),
  };
  const api = createMockApi({
    scenario: () => current.scenario,
    appFormat: () => current.appFormat,
  });

  return async function respond(request: IncomingMessage, response: ServerResponse, next: () => void): Promise<void> {
    const url = new URL(request.url ?? "/", "http://innoscale.mock");
    const requestedScenario = url.searchParams.get("mock");
    const requestedApp = url.searchParams.get("app");

    if (!isMockedPath(url.pathname)) {
      // Both switches at once have to travel in one response, so they share one header.
      const cookies: string[] = [];
      if (requestedScenario) cookies.push(cookie(MOCK_SCENARIO_COOKIE, parseMockScenario(requestedScenario)));
      if (requestedApp) cookies.push(cookie(MOCK_APP_COOKIE, parseMockAppFormat(requestedApp)));
      if (cookies.length > 0) response.setHeader("Set-Cookie", cookies);
      next();
      return;
    }

    current = {
      scenario: parseMockScenario(readCookie(request.headers.cookie, MOCK_SCENARIO_COOKIE) ?? options.scenario),
      appFormat: parseMockAppFormat(readCookie(request.headers.cookie, MOCK_APP_COOKIE) ?? options.appFormat),
    };
    if (url.pathname.startsWith(APP_PREFIX)) {
      // Pins that are not stand-ins, and files the build does not have, are the mock API's to answer.
      const mockRequest: MockRequest = {
        method: (request.method ?? "GET").toUpperCase(),
        path: url.pathname,
        query: url.searchParams,
        body: null,
      };
      const answer = async () => send(response, request, await api.handle(mockRequest));
      await serveStandIn(url, mockRequest.method, response, current.appFormat, answer);
      return;
    }

    const mockRequest: MockRequest = {
      method: (request.method ?? "GET").toUpperCase(),
      path: url.pathname,
      query: url.searchParams,
      body: parseJson(await readBody(request)),
    };
    await send(response, request, await api.handle(mockRequest));
  };
}

async function send(response: ServerResponse, request: IncomingMessage, result: MockResponse): Promise<void> {
  if (result.hangup) {
    // The gateway is "down": drop the connection without answering.
    request.socket.destroy();
    return;
  }
  response.statusCode = result.status;
  for (const [name, value] of Object.entries(result.headers)) response.setHeader(name, value);
  response.setHeader("Cache-Control", "no-store");
  if (!result.stream) {
    // A string body is already a document (e.g. the mock login page); anything else is JSON.
    response.end(typeof result.body === "string" ? result.body : result.body === undefined ? undefined : JSON.stringify(result.body));
    return;
  }
  const stream = result.stream;
  // The response's "close" is the client going away; the request's own "close" only means its body was read.
  response.on("close", () => stream.cancel());
  try {
    for await (const frame of stream) {
      if (response.destroyed) break;
      response.write(frame);
    }
  } finally {
    stream.cancel();
    if (!response.destroyed) response.end();
  }
}

/**
 * Static files of the stand-in App builds (`.mock-app/opencode-app/<pin>/`),
 * built on first request. `manifest.json` answers with the manifest of the
 * format this browser asked for.
 */
async function serveStandIn(
  url: URL,
  method: string,
  response: ServerResponse,
  appFormat: MockAppFormat,
  answer: () => Promise<void>,
): Promise<void> {
  const segments = url.pathname.slice(APP_PREFIX.length).split("/");
  const pin = decodeLenient(segments[0] ?? "");
  if (!pin) {
    plainText(response, 404, "No pin in the App path");
    return;
  }
  let built: { dir: string } | null;
  try {
    built = await ensureStandIn(pin);
  } catch (error) {
    plainText(
      response,
      500,
      `The stand-in App build for pin ${pin} failed:\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
    return;
  }
  // Not a stand-in pin: the mock API answers, with a 404 like an unpublished build.
  if (!built) {
    await answer();
    return;
  }
  const base = standInDir(pin);
  let relative = segments.slice(1).join("/");
  if (relative === "manifest.json" && appFormat === "module") relative = "manifest.module.json";
  const file = path.join(base, relative);
  if (relative.split("/").some((segment) => segment === "..") || !file.startsWith(`${base}${path.sep}`)) {
    plainText(response, 404, "Not found");
    return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    // A file the build does not have. The mock API still knows the scenario manifests.
    if (relative.startsWith("manifest")) {
      await answer();
      return;
    }
    plainText(response, 404, `Not found in the stand-in App build ${pin}: ${relative}`);
    return;
  }
  response.statusCode = 200;
  response.setHeader("Content-Type", CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream");
  response.setHeader("Cache-Control", "no-store");
  if (method === "HEAD") {
    response.end();
    return;
  }
  // The build directory can be replaced between the check above and the open; a failed stream must not throw uncaught.
  createReadStream(file)
    .on("error", () => response.destroy())
    .pipe(response);
}
