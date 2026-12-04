import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { APP_EMBED_ENTRY, APP_EMBED_STYLE, APP_SERVER_URL, appBase } from "./build.mjs";
import { classifyEntry, classifyRoutes, readPath } from "./protocol.mjs";
import { signTicket } from "./ticket.mjs";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

/**
 * The headers of one hop of a connection, which never travel on to the next (RFC 9110 §7.6.1), with the two a
 * Gateway adds or replaces itself: the browser's cookies, which are the front end's to read, and whatever
 * authorization it carried, which the Gateway's ticket replaces.
 */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "authorization",
];

/** The headers of `headers` that go on to the runtime: none of the hop's, none named by its `connection`. */
function forwardable(headers) {
  const named = String(headers.connection ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !HOP_BY_HOP.includes(name.toLowerCase()) && !named.includes(name.toLowerCase())),
  );
}

/** The status line and headers the Gateway answers with, and a body that says nothing it should not. */
function answer(response, status, tag, message) {
  if (response.headersSent) return response.end();
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  return response.end(JSON.stringify({ _tag: tag, message }));
}

/**
 * A stand-in for the InnoScale front end and its Agent Gateway, for trying the official App in a real browser
 * against one runtime (requirement §6.3.1 and §6.4). It serves
 * - a page of its own that mounts the App into `#opencode-slot` through the library build, at every path the
 *   App navigates to; with `?mode=iframe` the standalone App in an iframe instead, the fallback of §6.3.1;
 * - the App's files from `dist-app/<pinId>/`;
 * - `/api/opencode`, proxied to the runtime with a fresh Runtime Ticket on every request in place of the
 *   server password, which never reaches the browser. The real Gateway does the same, with the user's
 *   session cookie deciding whether it signs at all.
 *
 * It also does what `pins/<pinId>/protocol.md` says a Gateway should do with each route (tools/lib/protocol.mjs):
 * what that note tells a Gateway not to forward is refused here too, with 403, so that a test proves the App
 * gets by without it; so is every path that is not one of the API's routes, with 404. A path is read as the
 * runtime reads it (protocol.mjs `readPath`) and forwarded in that form, so what the runtime reads is what
 * was matched. The routes are the runtime's own, read from the OpenAPI document it serves, or `openapi` when
 * one is given. Without a document there is no telling a route from any other path, so nothing under
 * `/api/opencode` is forwarded: it answers 503, and the requests are recorded as `unsorted` under the policy
 * `none`. Each recorded request says which of the four lists it is on (`policy`), or `outside`, and how it
 * ended: the status the runtime answered with; 502 when the runtime could not be reached; or 499 with
 * `dropped: true` when the browser went away before the runtime answered and the Gateway gave the request
 * up itself.
 *
 * The Gateway listens only once it has asked the runtime for its routes, so that nothing is answered from
 * before it knows them. What it cannot do, it says in its log and answers with a body that names neither the
 * runtime's address nor the error behind it.
 */
export async function startGateway({ appDir, pinId, runtime, ticket, userId = "demo-user", port = 0, log = () => {}, openapi }) {
  const base = appBase(pinId);
  const requests = [];
  const document = openapi ?? (await servedOpenapi(runtime.baseUrl, ticket, userId, log));
  const classes = document ? classifyRoutes(document) : undefined;
  const policy = classes ? "enforced" : "none";
  const lists = ["key", "blocked", "privileged", "rest"];
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      log(`gateway: ${request.method} ${String(request.url).slice(0, 200)} failed: ${error.message}`);
      answer(response, 500, "UnknownError", "the Gateway could not handle the request");
    });
  });
  server.on("clientError", (error, socket) => {
    // A request Node itself cannot parse ends the connection; there is no answer to give.
    log(`gateway: a client's request could not be read: ${error.code ?? error.message}`);
    socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  async function handle(request, response) {
    const target = new URL(request.url ?? "/", url);
    if (target.pathname === APP_SERVER_URL || target.pathname.startsWith(`${APP_SERVER_URL}/`)) {
      return proxy(request, response, target);
    }
    if (target.pathname === base || target.pathname.startsWith(base)) {
      return serveFile(request, response, path.join(appDir, decodeURIComponent(target.pathname.slice(base.length))));
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405);
      return response.end();
    }
    response.writeHead(200, { "content-type": TYPES[".html"], "cache-control": "no-store" });
    response.end(page(pinId, target.searchParams.get("mode")));
  }

  /** The API as the runtime declares it, asked for with a ticket as the Gateway asks for everything. */
  async function servedOpenapi(baseUrl, ticket, userId, log) {
    try {
      const response = await fetch(`${baseUrl}/openapi.json`, {
        headers: {
          authorization: `Bearer ${signTicket(ticket.privateKey, { sandboxId: ticket.sandboxId, opencodeSessionId: "any", userId })}`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status !== 200) {
        log(`gateway: the runtime answered ${response.status} for its OpenAPI document; nothing will be forwarded`);
        return undefined;
      }
      const document = await response.json();
      if (Object.keys(document.paths ?? {}).length === 0) log("gateway: the runtime's OpenAPI document declares no route; nothing will be forwarded");
      return Object.keys(document.paths ?? {}).length > 0 ? document : undefined;
    } catch (error) {
      log(`gateway: the runtime's OpenAPI document could not be read (${error.message}); nothing will be forwarded`);
      return undefined;
    }
  }

  function proxy(request, response, target) {
    const route = `${target.pathname.slice(APP_SERVER_URL.length)}${target.search}` || "/";
    const read = classes ? readPath(route) : undefined;
    const entry = read ? classifyEntry(classes, request.method, route) : undefined;
    const sorted = entry ? lists.find((name) => classes[name].includes(entry)) : classes ? "outside" : "unsorted";
    const shown = (incoming) => (incoming.headers["content-type"]?.includes("event-stream") ? `${route} (events)` : route);
    const refused = (status, tag, why) => {
      requests.push({ method: request.method, route, status, policy: sorted });
      return answer(response, status, tag, `the Gateway does not forward ${request.method} ${route.split("?")[0]}: ${why}`);
    };
    if (!classes) return refused(503, "ServiceUnavailableError", "it has no route table for this runtime, and forwards nothing without one");
    if (sorted === "blocked") return refused(403, "ForbiddenError", entry.reason);
    if (sorted === "outside") return refused(404, "NotFoundError", "not a route of this runtime's API, as the path reads once normalized");
    // The path sent on is the path that was matched: decoded as the runtime decodes it, encoded once.
    const sent = `${read.segments.map((segment) => encodeURIComponent(segment)).join("/")}${read.search}`;
    // The Gateway names the session a request is for; the runtime checks that it is one of its own sandbox's.
    // The route that lists and makes sessions names none: such a request is for "any", as one outside the
    // session routes is.
    const session = read.segments[0] === "api" && read.segments[1] === "session" ? (read.segments[2] ?? "any") : "any";
    const upstream = new URL(sent, runtime.baseUrl);
    const headers = forwardable(request.headers);
    headers.host = upstream.host;
    headers.authorization = `Bearer ${signTicket(ticket.privateKey, {
      sandboxId: ticket.sandboxId,
      opencodeSessionId: session,
      userId,
    })}`;
    // Dropped by this Gateway when the browser goes away before the runtime answered. The error that the
    // dropping raises is the dropping: a request nobody waits for any more is neither refused here nor a
    // runtime that could not be reached, and is recorded as the client's own closing (499).
    let dropped = false;
    const forwarded = http.request(upstream, { method: request.method, headers }, (incoming) => {
      requests.push({ method: request.method, route: shown(incoming), status: incoming.statusCode, policy: sorted });
      if (!response.headersSent) response.writeHead(incoming.statusCode ?? 502, forwardable(incoming.headers));
      incoming.on("error", (error) => {
        log(`gateway: the runtime's answer to ${request.method} ${route.split("?")[0]} broke off: ${error.message}`);
        response.destroy();
      });
      incoming.pipe(response);
    });
    forwarded.on("error", (error) => {
      if (dropped) {
        log(`gateway: the browser went away while ${request.method} ${route.split("?")[0]} was with the runtime; the request was dropped`);
        requests.push({ method: request.method, route, status: 499, policy: sorted, dropped: true });
        return;
      }
      log(`gateway: ${request.method} ${route.split("?")[0]} could not reach the runtime: ${error.message}`);
      requests.push({ method: request.method, route, status: 502, policy: sorted });
      answer(response, 502, "ServiceUnavailableError", "the Gateway could not reach the runtime");
    });
    // A client that goes away takes its request with it: the runtime is not left working on an answer nobody
    // reads. The response's own `close` is what says so; the request's also fires when its body was read whole.
    response.on("close", () => {
      if (!response.writableFinished) {
        dropped = true;
        forwarded.destroy();
      }
    });
    request.on("error", (error) => {
      log(`gateway: a client's ${request.method} ${route.split("?")[0]} could not be read: ${error.message}`);
      dropped = true;
      forwarded.destroy();
    });
    request.pipe(forwarded);
  }

  function serveFile(request, response, file) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405);
      return response.end();
    }
    // A directory serves its index.html, so /opencode-app/<pinId>/ is the standalone App's page.
    const wanted = fs.existsSync(file) && fs.statSync(file).isDirectory() ? path.join(file, "index.html") : file;
    // dist-app/<pinId> may itself be under a symlink, and so may a file in it: where each really is decides.
    const root = fs.realpathSync(appDir);
    const resolved = fs.existsSync(wanted) ? fs.realpathSync(wanted) : path.resolve(wanted);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      response.writeHead(403);
      return response.end();
    }
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      response.writeHead(404, { "content-type": "text/plain" });
      return response.end(`no ${path.relative(root, resolved)} in the App build`);
    }
    response.writeHead(200, { "content-type": TYPES[path.extname(resolved)] ?? "application/octet-stream", "cache-control": "no-cache" });
    if (request.method === "HEAD") return response.end();
    const stream = fs.createReadStream(resolved);
    stream.on("error", (error) => {
      log(`gateway: ${path.relative(root, resolved)} could not be read: ${error.message}`);
      response.destroy();
    });
    stream.pipe(response);
  }

  log(
    `gateway on ${url}: page mounting the App from ${base}${APP_EMBED_ENTRY}, ${APP_SERVER_URL} proxied to ${runtime.baseUrl} with tickets for sandbox ${ticket.sandboxId}` +
      (classes
        ? `; what the protocol note says not to forward is refused (${classes.blocked.length} routes), and so is every path that is not one of the API's ${Object.values(classes).flat().length}`
        : "; the runtime served no OpenAPI document, so nothing under /api/opencode is forwarded (503)"),
  );
  return {
    url,
    requests,
    /**
     * `enforced` when the routes were sorted by the protocol note's rules, the refused ones answered 403 and
     * every other path outside the API 404; `none` when there is no route table and nothing is forwarded (503).
     */
    policy,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  };
}

/** The host page: InnoScale's own header, then the App in the slot. */
function page(pinId, mode) {
  const base = appBase(pinId);
  const iframe = mode === "iframe";
  const header = `
  <header>
    <strong>InnoScale</strong>
    <span>${iframe ? "宿主页面 · 同源 iframe 兜底" : '宿主页面 · 同页 DOM 挂载到 <code>#opencode-slot</code>'}</span>
    <span id="status"></span>
    <a href="?mode=${iframe ? "mount" : "iframe"}">${iframe ? "改为同页挂载" : "改为 iframe 方式"}</a>
  </header>`;
  const style = `
  html, body { margin: 0; height: 100%; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { display: flex; flex-direction: column; }
  header { display: flex; align-items: center; gap: 16px; height: 48px; padding: 0 16px; background: #1f2937; color: #e5e7eb; font-size: 14px; }
  header code { color: #fbbf24; }
  header a { color: #93c5fd; margin-left: auto; }
  #opencode-slot { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  iframe { flex: 1; min-height: 0; border: 0; width: 100%; }`;
  if (iframe) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>InnoScale × OpenCode ${pinId}（iframe）</title>
  <style>${style}</style>
</head>
<body>${header}
  <iframe src="${base}" title="OpenCode"></iframe>
</body>
</html>
`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>InnoScale × OpenCode ${pinId}</title>
  <link rel="stylesheet" href="${base}${APP_EMBED_STYLE}" />
  <style>${style}</style>
</head>
<body>${header}
<div id="opencode-slot"></div>
<script type="module">
  import { mount } from "${base}${APP_EMBED_ENTRY}";
  // A page with routes of its own mounts the App under a base path, the way this one does for /sandbox/<id>
  // (also given as ?base=...): the base must come from the page's own routing, not from the App's URL.
  const base = new URLSearchParams(location.search).get("base") ?? location.pathname.match(/^\\/sandbox\\/[^/]+/)?.[0];
  const options = { serverUrl: "${APP_SERVER_URL}", basePath: base ?? undefined };
  const mounted = await mount(document.getElementById("opencode-slot"), options);
  document.getElementById("status").textContent = \`OpenCode \${mounted.version} · pin \${mounted.pinId} · routes under \${mounted.basePath || "/"}\`;
  window.__opencode = mounted;
</script>
</body>
</html>
`;
}
