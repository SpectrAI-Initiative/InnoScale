import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeSession {
  id: string;
  directory: string;
  parentID?: string;
  /** What an import put into the session. */
  messages?: unknown[];
  /** Answers the session as idle with some tokens, the way the Gateway's settlement reads a finished turn. */
  settled?: boolean;
}

/** One request as the fake runtime received it. */
export interface FakeRequest {
  method: string;
  /** The path exactly as it arrived, percent-encoding included. */
  path: string;
  query: URLSearchParams;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** True when the Gateway dropped the connection before the response ended. */
  aborted: boolean;
}

export interface FakeOpenCodeOptions {
  /** The runtime's Basic password; the user name is always `opencode`. */
  password: string;
  sessions?: FakeSession[];
  /** Session ids handed out by create, fork and import, in order. */
  nextIds?: string[];
  /** `GET /api/file` answers with these headers. */
  fileHeaders?: Record<string, string>;
}

export interface FakeOpenCode {
  url: string;
  readonly requests: FakeRequest[];
  readonly sessions: FakeSession[];
  /** Imports left to answer with a 500; an import that is not refused stores its messages. */
  refuseImports: number;
  /** Message-list reads left to answer with a 500. */
  refuseMessageLists: number;
  /** Puts the sessions and the stock of new ids back to a given state. */
  reset(state: Pick<FakeOpenCodeOptions, "sessions" | "nextIds">): void;
  /** Sends one event to every connected `/api/event` stream. */
  emit(event: Record<string, unknown>): void;
  close(): Promise<void>;
}

function json(response: http.ServerResponse, status: number, body: unknown) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": String(payload.length),
  });
  response.end(payload);
}

const FILE = Buffer.from(Array.from({ length: 1024 }, (_, index) => index % 251));

/**
 * The few OpenCode 2.4.3 routes the Gateway tests need, on a real TCP server:
 * Basic auth, session create/read/fork/move/import/delete, the event stream,
 * a byte range download, and an echo route that shows what arrived. Every
 * request is recorded. Never bundled into the image.
 */
export async function startFakeOpenCode(options: FakeOpenCodeOptions): Promise<FakeOpenCode> {
  const requests: FakeRequest[] = [];
  const sessions: FakeSession[] = options.sessions ? options.sessions.map((s) => ({ ...s })) : [];
  const pendingIds = [...(options.nextIds ?? [])];
  let refusedImports = 0;
  let refusedLists = 0;
  const streams = new Set<http.ServerResponse>();
  const expectedAuth = `Basic ${Buffer.from(`opencode:${options.password}`).toString("base64")}`;

  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://fake");
    const record: FakeRequest = {
      method: request.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: request.headers,
      body: Buffer.alloc(0),
      aborted: false,
    };
    requests.push(record);
    response.on("close", () => {
      if (!response.writableFinished) record.aborted = true;
    });

    if (request.headers.authorization !== expectedAuth) {
      request.resume();
      json(response, 401, { _tag: "UnauthorizedError", status: 401 });
      return;
    }

    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      record.body = Buffer.concat(chunks);
      route(url, record, response);
    });
  });

  const nextId = (): string | undefined => pendingIds.shift();

  const bodyOf = (request: FakeRequest) =>
    request.body.length > 0
      ? (JSON.parse(request.body.toString("utf8")) as Record<string, unknown>)
      : {};

  function route(url: URL, request: FakeRequest, response: http.ServerResponse) {
    const { path, method } = request;

    if (path === "/api/echo") {
      json(response, 200, {
        method,
        path,
        query: Object.fromEntries(request.query),
        headers: request.headers,
        body: request.body.toString("utf8"),
      });
      return;
    }
    if (method === "GET" && path === "/api/info") {
      json(response, 200, { data: { id: "fake-opencode", version: "2.4.3" } });
      return;
    }
    if (method === "GET" && path === "/api/config") {
      json(response, 200, { data: { apiKey: "provider-key-in-clear-text" } });
      return;
    }
    if (method === "GET" && path === "/api/event") {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      response.write('data: {"type":"server.connected"}\n\n');
      streams.add(response);
      response.on("close", () => streams.delete(response));
      return;
    }
    if (method === "GET" && path === "/api/slow") {
      response.writeHead(200, { "content-type": "text/plain" });
      let step = 0;
      const timer = setInterval(() => {
        step += 1;
        response.write(`chunk ${step}\n`);
        if (step === 3) {
          clearInterval(timer);
          response.end();
        }
      }, 25);
      response.on("close", () => clearInterval(timer));
      return;
    }
    if (method === "GET" && path === "/api/never") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.write("headers sent, body never ends");
      return;
    }
    if (method === "GET" && path === "/api/file") {
      const etag = '"file-etag"';
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { etag });
        response.end();
        return;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(String(request.headers.range ?? ""));
      const headers = { etag, "content-type": "application/octet-stream", ...options.fileHeaders };
      if (range) {
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), FILE.length - 1);
        response.writeHead(206, {
          ...headers,
          "content-range": `bytes ${start}-${end}/${FILE.length}`,
          "content-length": String(end - start + 1),
        });
        response.end(FILE.subarray(start, end + 1));
        return;
      }
      response.writeHead(200, { ...headers, "content-length": String(FILE.length) });
      response.end(FILE);
      return;
    }

    if (method === "POST" && path === "/api/session") {
      const body = bodyOf(request);
      const location = body.location as { directory: string } | undefined;
      const id = typeof body.id === "string" ? body.id : nextId();
      if (id === undefined) {
        json(response, 500, { _tag: "InternalServerError" });
        return;
      }
      const session: FakeSession = { id, directory: location?.directory ?? process.cwd() };
      sessions.push(session);
      json(response, 200, { data: { id: session.id, projectID: "proj_test", location, permissions: body.permissions } });
      return;
    }
    if (method === "GET" && path === "/api/session") {
      json(response, 200, { data: sessions.map((session) => ({ id: session.id })) });
      return;
    }

    const session = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path);
    if (session) {
      const current = sessions.find((item) => item.id === session[1]);
      const rest = session[2] ?? "";
      if (current && method === "GET" && rest === "") {
        json(response, 200, {
          data: {
            id: current.id,
            parentID: current.parentID,
            location: { directory: current.directory },
            ...(current.settled
              ? { tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } }, time: { idle: Date.now() + 60_000 } }
              : {}),
          },
        });
        return;
      }
      if (current && method === "POST" && rest === "/prompt") {
        json(response, 200, { data: {} });
        return;
      }
      if (current && method === "POST" && rest === "/command") {
        json(response, 200, { data: {} });
        return;
      }
      if (current && method === "GET" && rest === "/message") {
        if (refusedLists > 0) {
          refusedLists -= 1;
          response.writeHead(500);
          response.end();
          return;
        }
        json(response, 200, { data: current.messages ?? [] });
        return;
      }
      if (current && method === "PATCH" && rest === "") {
        response.writeHead(204);
        response.end();
        return;
      }
      if (current && method === "POST" && rest === "/move") {
        current.directory = String(bodyOf(request).directory);
        response.writeHead(204);
        response.end();
        return;
      }
      if (current && method === "DELETE" && rest === "") {
        sessions.splice(sessions.indexOf(current), 1);
        response.writeHead(204);
        response.end();
        return;
      }
      if (current && method === "POST" && rest === "/fork") {
        const id = nextId();
        if (id === undefined) {
          json(response, 500, { _tag: "InternalServerError" });
          return;
        }
        const forked: FakeSession = { id, directory: current.directory, parentID: current.id };
        sessions.push(forked);
        json(response, 200, { data: { id } });
        return;
      }
      json(response, 404, { _tag: "Session.NotFoundError" });
      return;
    }
    if (method === "POST" && path === "/api/experimental/session/import") {
      const info = bodyOf(request).info as { id: string } | undefined;
      if (!info?.id) {
        json(response, 400, { _tag: "InvalidRequestError" });
        return;
      }
      if (refusedImports > 0) {
        refusedImports -= 1;
        json(response, 500, { _tag: "InternalServerError" });
        return;
      }
      const body = bodyOf(request) as { messages?: unknown[] };
      sessions.push({ id: info.id, directory: "imported-elsewhere", messages: body.messages ?? [] });
      json(response, 200, { data: { id: info.id } });
      return;
    }
    json(response, 404, { _tag: "NotFound" });
  }

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    sessions,
    get refuseImports() {
      return refusedImports;
    },
    set refuseImports(count: number) {
      refusedImports = count;
    },
    get refuseMessageLists() {
      return refusedLists;
    },
    set refuseMessageLists(count: number) {
      refusedLists = count;
    },
    reset(state) {
      sessions.splice(0, sessions.length, ...(state.sessions ?? []).map((session) => ({ ...session })));
      pendingIds.splice(0, pendingIds.length, ...(state.nextIds ?? []));
      refusedImports = 0;
      refusedLists = 0;
    },
    emit(event) {
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const stream of streams) stream.write(frame);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
