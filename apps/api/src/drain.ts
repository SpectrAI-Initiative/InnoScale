import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";

const control = "/internal/ci/drain";
let maintenance = 0;
let reservedUntil = 0;

export function beginMaintenance() {
  if (Date.now() < reservedUntil) return false;
  maintenance++;
  return true;
}

export function endMaintenance() {
  maintenance--;
}

export function installDrain(app: FastifyInstance, enabled: boolean) {
  const events = new Set<ServerResponse>();
  const active = new Set<ServerResponse>();
  let until = 0;

  function finishEvents() {
    app.log.info({ subscriptions: events.size, active: active.size, maintenance }, "draining API");
    for (const stream of events) {
      if (stream.headersSent) stream.end();
      else stream.writeHead(503, { "Retry-After": "2" }).end();
    }
  }

  app.addHook("onRequest", async (request, reply) => {
    const path = request.url.split("?")[0];
    if (path === control || path === "/health") return;
    if (Date.now() < until) return reply.code(503).header("Retry-After", "2").send({ error: "Restarting" });
    const subscribe = request.method === "GET" && /^\/api\/opencode\/api\/(global\/)?event\/?$/.test(path);
    const group = subscribe ? events : active;
    const raw = reply.raw;
    group.add(raw);
    const remove = () => { group.delete(raw); };
    raw.once("finish", remove);
    raw.once("close", remove);
  });

  if (enabled) {
    app.post(control, async (request, reply) => {
      if (request.raw.socket.remoteAddress !== "127.0.0.1") return reply.code(404).send();
      if (active.size || maintenance || [...events].some((stream) => !stream.headersSent)) {
        return reply.code(409).send({ busy: true });
      }
      // Reserved only until the local deployment starts. A lost runner cannot strand this API.
      until = reservedUntil = Date.now() + 15000;
      finishEvents();
      return { drained: true };
    });
  }

  app.addHook("preClose", async () => {
    finishEvents();
    app.server.closeIdleConnections();
  });
  app.addHook("onClose", async () => {
    if (reservedUntil === until) reservedUntil = 0;
  });
}
