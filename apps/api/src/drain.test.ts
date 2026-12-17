import Fastify from "fastify";
import { get } from "node:http";
import { describe, expect, it } from "vitest";
import { installDrain } from "./drain";

describe("deployment drain", () => {
  it("keeps protected work alive and rejects off-host control", async () => {
    const app = Fastify();
    installDrain(app, true);
    let done!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    app.post("/relay/v1/chat/completions", async () => {
      started();
      await new Promise<void>((resolve) => { done = resolve; });
      return "finished";
    });
    const gate = (remoteAddress = "127.0.0.1") =>
      app.inject({ method: "POST", url: "/internal/ci/drain", remoteAddress });
    try {
      expect((await gate("172.17.16.7")).statusCode).toBe(404);
      const active = app.inject({ method: "POST", url: "/relay/v1/chat/completions" }).then((r) => r.body);
      await entered;
      expect((await gate()).statusCode).toBe(409);
      done();
      expect(await active).toBe("finished");
      expect((await gate()).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/relay/v1/chat/completions" })).statusCode).toBe(503);
    } finally {
      done?.();
      await app.close();
    }
  });
  it("closes only the event subscription before Fastify waits on active responses", async () => {
    const app = Fastify();
    installDrain(app, false);
    app.get("/api/opencode/api/event", async (_, reply) => {
      reply.hijack();
      reply.raw.writeHead(200, { "Content-Type": "text/event-stream" });
      reply.raw.write("data: ping\n\n");
    });
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const stream = get(origin + "/api/opencode/api/event");
    try {
      await new Promise<void>((resolve, reject) => {
        stream.on("response", (r) => r.once("data", () => resolve())).on("error", reject);
      });
      await app.close();
    } finally {
      stream.destroy();
    }
  }, 2500);
});
