import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeSession {
  id: string;
  directory: string;
  parentID?: string;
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
  /** Initial projected messages per session id for `GET /api/session/:id/message`. */
  sessionMessages?: Record<string, Array<Record<string, unknown>>>;
}

export interface FakeOpenCode {
  url: string;
  readonly requests: FakeRequest[];
  readonly sessions: FakeSession[];
  /** Puts the sessions and the stock of new ids back to a given state. */
  reset(state: Pick<FakeOpenCodeOptions, "sessions" | "nextIds" | "sessionMessages">): void;
  /** Sends one event to every connected `/api/event` stream. */
  emit(event: Record<string, unknown>): void;
  /** Inserts or replaces a projected message for `GET /api/session/:id/message`. */
  upsertSessionMessage(sessionId: string, message: Record<string, unknown>): void;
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
 * The few OpenCode 2.1.4 routes the Gateway tests need, on a real TCP server:
 * Basic auth, session create/read/fork/move/import/delete, the event stream,
 * a byte range download, and an echo route that shows what arrived. Every
 * request is recorded. Never bundled into the image.
 */
export async function startFakeOpenCode(options: FakeOpenCodeOptions): Promise<FakeOpenCode> {
  const requests: FakeRequest[] = [];
  const sessions: FakeSession[] = options.sessions ? options.sessions.map((s) => ({ ...s })) : [];
  const pendingIds = [...(options.nextIds ?? [])];
  const sessionMessages = new Map<string, Array<Record<string, unknown>>>(
    Object.entries(options.sessionMessages ?? {}).map(([id, items]) => [id, [...items]]),
  );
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
      json(response, 200, { data: { id: "fake-opencode", version: "2.1.4" } });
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
      json(response, 200, { data: { id: session.id, location, permissions: body.permissions } });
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
      if (current && method === "GET" && rest === "/message") {
        const all = sessionMessages.get(current.id) ?? [];
        const limitRaw = Number(request.query.get("limit") ?? "200");
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : 200;
        const cursorRaw = request.query.get("cursor");
        const offset = cursorRaw !== null && Number.isFinite(Number(cursorRaw)) ? Math.max(0, Number(cursorRaw)) : 0;
        const page = all.slice(offset, offset + limit);
        const nextOffset = offset + page.length;
        json(response, 200, {
          data: page,
          cursor: nextOffset < all.length ? { next: String(nextOffset) } : {},
        });
        return;
      }
      if (current && method === "GET" && rest === "") {
        json(response, 200, {
          data: { id: current.id, parentID: current.parentID, location: { directory: current.directory } },
        });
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
      sessions.push({ id: info.id, directory: "imported-elsewhere" });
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
    reset(state) {
      sessions.splice(0, sessions.length, ...(state.sessions ?? []).map((session) => ({ ...session })));
      pendingIds.splice(0, pendingIds.length, ...(state.nextIds ?? []));
      sessionMessages.clear();
      for (const [id, items] of Object.entries(state.sessionMessages ?? {})) {
        sessionMessages.set(id, [...items]);
      }
    },
    emit(event) {
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const stream of streams) stream.write(frame);
    },
    upsertSessionMessage(sessionId, message) {
      const list = sessionMessages.get(sessionId) ?? [];
      const idx = list.findIndex((item) => item.id === message.id);
      if (idx >= 0) list[idx] = message;
      else list.push(message);
      sessionMessages.set(sessionId, list);
    },
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
