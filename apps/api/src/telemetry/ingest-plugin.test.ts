import Fastify from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "@/types/auth";
import { buildApp } from "../app";
import { loadConfig } from "../config";
import { cookieFor, createMemoryDeps } from "../testing/memory-deps";
import { createTelemetryBatcher } from "./batcher";
import { telemetryEventToClsLog } from "./cls-protobuf";
import { telemetryIngestPlugin } from "./ingest-plugin";
import type { TelemetryEvent } from "./types";

const originalAuthMode = process.env.AUTH_MODE;

function makeUser(id: string): AuthContext {
  return {
    user: {
      id,
      email: `${id}@example.com`,
      name: id,
      role: "user",
      isActive: true,
      lastLoginAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    session: { id: `sess-${id}`, expiresAt: "2027-01-01T00:00:00.000Z" },
    token: `token-${id}`,
  };
}

const alice = makeUser("alice");
const runtime = {
  baseUrl: "http://opencode:4096",
  password: "pw",
  sandboxId: "static-sidecar",
  pin: "2.1.4",
  forceDeny: [] as string[],
};

const apiConfig = loadConfig({
  OPENCODE_PASSWORD: "pw",
  RELAY_KEY: "relay-key",
  RELAY_UPSTREAM_API_KEY: "upstream-key",
});

function validBatch(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: "1",
    clientSessionId: "tab_abc",
    sentAtMs: 1_797_000_005_000,
    events: [
      {
        eventId: "ui_evt_1",
        eventType: "ui.button.clicked",
        clientTimeMs: 1_797_000_001_000,
        uiSeq: 1,
        actionId: "session.agent.create",
        context: {
          routePattern: "/workspace/:workspaceId",
          shellView: "agent",
          uiZone: "rail",
          workspaceId: "ws_1",
          productSessionId: "prod_1",
          opencodeSessionId: "oc_1",
          runtimePin: "2.1.4",
        },
        target: {
          label: "新建对话任务",
          targetId: "prod_new",
        },
      },
    ],
    ...overrides,
  };
}

describe("telemetryIngestPlugin", () => {
  beforeEach(() => {
    process.env.AUTH_MODE = "local";
  });

  afterEach(() => {
    if (originalAuthMode === undefined) delete process.env.AUTH_MODE;
    else process.env.AUTH_MODE = originalAuthMode;
  });

  it("returns 204 when mode is off", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const app = await buildApp({ config: apiConfig, logger: false, deps: memory.deps });

    const res = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      payload: validBatch(),
    });
    expect(res.statusCode).toBe(204);
    await app.close();
  });

  it("returns 401 when unauthenticated", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const recorded: TelemetryEvent[] = [];
    const batcher = createTelemetryBatcher({
      localLog: { async append(events) { recorded.push(...events); } },
    });
    memory.deps.telemetry = { mode: "local", env: "daily", batcher };
    const app = await buildApp({ config: apiConfig, logger: false, deps: memory.deps });

    const res = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      payload: validBatch(),
    });
    expect(res.statusCode).toBe(401);
    expect(recorded).toHaveLength(0);
    await batcher.close();
    await app.close();
  });

  it("accepts valid batch, enforces server userId/env, derives entity/action, and encodes cleanly for CLS", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const recorded: TelemetryEvent[] = [];
    const batcher = createTelemetryBatcher({
      localLog: { async append(events) { recorded.push(...events); } },
    });
    const app = Fastify({ logger: false });
    await app.register(telemetryIngestPlugin, {
      authenticate: memory.deps.authenticate,
      mode: "cls",
      env: "prod",
      batcher,
      now: () => 1_797_000_005_000,
    });

    const res = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch(),
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ accepted: 1 });

    await batcher.close();
    expect(recorded).toHaveLength(1);
    const evt = recorded[0]!;
    expect(evt.eventType).toBe("ui.button.clicked");
    expect(evt.userId).toBe("alice");
    expect(evt.env).toBe("prod");
    expect(evt.timeMs).toBe(1_797_000_001_000);
    expect(evt.fields).toMatchObject({
      event_source: "web_ui",
      client_session_id: "tab_abc",
      ui_seq: "1",
      action_id: "session.agent.create",
      target_entity: "agent_session",
      target_action: "create",
      ui_zone: "rail",
      route_pattern: "/workspace/:workspaceId",
      shell_view: "agent",
    });
    expect(evt.payload).toMatchObject({
      element_label: "新建对话任务",
      target_id: "prod_new",
      client_time_ms: 1_797_000_001_000,
      received_at_ms: 1_797_000_005_000,
    });

    const clsLog = telemetryEventToClsLog(evt);
    const kv = Object.fromEntries(clsLog.contents.map((c) => [c.key, c.value]));
    expect(kv.event_source).toBe("web_ui");
    expect(kv.action_id).toBe("session.agent.create");
    expect(kv.target_entity).toBe("agent_session");
    expect(kv.target_action).toBe("create");
    expect(kv.user_id).toBe("alice");
    await app.close();
  });

  it("parses text/plain JSON payloads from navigator.sendBeacon", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const recorded: TelemetryEvent[] = [];
    const batcher = createTelemetryBatcher({
      localLog: { async append(events) { recorded.push(...events); } },
    });
    memory.deps.telemetry = { mode: "local", env: "daily", batcher };
    const app = await buildApp({ config: apiConfig, logger: false, deps: memory.deps });

    const res = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: {
        cookie: cookieFor(alice),
        "content-type": "text/plain;charset=UTF-8",
      },
      payload: JSON.stringify(validBatch()),
    });
    expect(res.statusCode).toBe(202);
    await batcher.close();
    expect(recorded).toHaveLength(1);
    await app.close();
  });

  it("rejects unknown actionId, >50 events, and malformed payloads with 400", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const enqueue = vi.fn();
    const batcher = { enqueue, flush: async () => undefined, close: async () => undefined };
    memory.deps.telemetry = { mode: "local", env: "daily", batcher };
    const app = await buildApp({ config: apiConfig, logger: false, deps: memory.deps });

    const badAction = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch({
        events: [
          {
            ...validBatch().events[0],
            actionId: "unknown.arbitrary.action",
          },
        ],
      }),
    });
    expect(badAction.statusCode).toBe(400);

    const tooMany = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch({
        events: Array.from({ length: 51 }, (_, i) => ({
          ...validBatch().events[0],
          eventId: `ui_${i}`,
          uiSeq: i,
        })),
      }),
    });
    expect(tooMany.statusCode).toBe(400);

    const badText = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: {
        cookie: cookieFor(alice),
        "content-type": "text/plain;charset=UTF-8",
      },
      payload: "{not-json",
    });
    expect(badText.statusCode).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
    await app.close();
  });

  it("clamps skewed client timestamps (>5m) to server receivedAtMs and enforces per-user rate limit", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const recorded: TelemetryEvent[] = [];
    const batcher = createTelemetryBatcher({
      localLog: { async append(events) { recorded.push(...events); } },
    });
    let currentTime = 1_797_000_000_000;
    const app = Fastify({ logger: false });
    await app.register(telemetryIngestPlugin, {
      authenticate: memory.deps.authenticate,
      mode: "local",
      env: "daily",
      batcher,
      now: () => currentTime,
      maxRequestsPerWindow: 2,
      maxEventsPerWindow: 10,
      rateWindowMs: 60_000,
    });

    const skewed = validBatch({
      events: [
        {
          ...validBatch().events[0],
          clientTimeMs: currentTime - 10 * 60_000,
        },
      ],
    });
    const r1 = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: skewed,
    });
    expect(r1.statusCode).toBe(202);

    const r2 = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch(),
    });
    expect(r2.statusCode).toBe(202);

    const r3 = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch(),
    });
    expect(r3.statusCode).toBe(429);

    currentTime += 61_000;
    const r4 = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch(),
    });
    expect(r4.statusCode).toBe(202);

    await batcher.close();
    expect(recorded[0]?.timeMs).toBe(1_797_000_000_000);
    await app.close();
  });

  it("emits target_id, from_value, and UTF-8-bounded to_value as top-level CLS fields on rename", async () => {
    const memory = createMemoryDeps({ users: [alice], workspaces: [], runtime });
    const recorded: TelemetryEvent[] = [];
    const batcher = createTelemetryBatcher({
      localLog: { async append(events) { recorded.push(...events); } },
    });
    const app = Fastify({ logger: false });
    await app.register(telemetryIngestPlugin, {
      authenticate: memory.deps.authenticate,
      mode: "cls",
      env: "daily",
      batcher,
      now: () => 1_797_000_005_000,
    });

    const longNextName = `新会话_${"中".repeat(120)}`;
    const res = await app.inject({
      method: "POST",
      url: "/api/telemetry/events",
      headers: { cookie: cookieFor(alice) },
      payload: validBatch({
        events: [
          {
            eventId: "ui_evt_rename_1",
            eventType: "ui.button.clicked",
            clientTimeMs: 1_797_000_001_000,
            uiSeq: 4,
            actionId: "session.agent.rename",
            context: {
              routePattern: "/workspace/:workspaceId",
              shellView: "agent",
              uiZone: "rail",
              workspaceId: "ws_1",
              productSessionId: "prod_1",
              opencodeSessionId: "oc_1",
              runtimePin: "2.1.4",
            },
            target: {
              label: "重命名",
              targetId: "prod_1",
              fromValue: "旧对话标题",
              toValue: longNextName,
            },
          },
        ],
      }),
    });
    expect(res.statusCode).toBe(202);

    await batcher.close();
    expect(recorded).toHaveLength(1);
    const evt = recorded[0]!;
    expect(evt.fields.target_id).toBe("prod_1");
    expect(evt.fields.from_value).toBe("旧对话标题");
    expect(evt.fields.to_value).toBeTruthy();
    expect(evt.fields.to_value).not.toBe(longNextName);
    expect(Buffer.byteLength(evt.fields.to_value!, "utf8")).toBeLessThanOrEqual(256);

    expect(evt.payload).toMatchObject({
      target_id: "prod_1",
      from_value: "旧对话标题",
      to_value: evt.fields.to_value,
    });

    const clsLog = telemetryEventToClsLog(evt);
    const kv = Object.fromEntries(clsLog.contents.map((c) => [c.key, c.value]));
    expect(kv.target_id).toBe("prod_1");
    expect(kv.from_value).toBe("旧对话标题");
    expect(kv.to_value).toBe(evt.fields.to_value);
    await app.close();
  });
});
