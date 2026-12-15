import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../deps";
import { truncateUtf8 } from "./correlator";
import type { TelemetryBatcher, TelemetryEnv, TelemetryEvent, TelemetryMode } from "./types";
import { isUiButtonActionId, UI_BUTTON_ACTIONS, UI_ZONES } from "./ui-actions";

export const MAX_INGEST_BODY_BYTES = 64 * 1024;
export const MAX_INGEST_BATCH_EVENTS = 50;
export const MAX_CLIENT_CLOCK_SKEW_MS = 5 * 60_000;
export const MAX_UI_LABEL_BYTES = 128;
export const MAX_UI_TARGET_ID_BYTES = 128;
export const MAX_UI_VALUE_BYTES = 256;

const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS_PER_WINDOW = 60;
const DEFAULT_MAX_EVENTS_PER_WINDOW = 600;

export interface TelemetryIngestOptions {
  authenticate: AppDeps["authenticate"];
  mode: TelemetryMode;
  env: TelemetryEnv;
  batcher?: TelemetryBatcher;
  now?: () => number;
  rateWindowMs?: number;
  maxRequestsPerWindow?: number;
  maxEventsPerWindow?: number;
}

const optionalBounded = (max: number) => z.string().max(max).optional();

const contextSchema = z.object({
  routePattern: optionalBounded(128),
  shellView: optionalBounded(64),
  uiZone: z.enum(UI_ZONES),
  workspaceId: optionalBounded(128),
  productSessionId: optionalBounded(128),
  opencodeSessionId: optionalBounded(128),
  runtimePin: optionalBounded(64),
});

const targetSchema = z.object({
  label: optionalBounded(512),
  targetId: optionalBounded(512),
  fromValue: optionalBounded(512),
  toValue: optionalBounded(512),
});

const ingestEventSchema = z.object({
  eventId: z.string().min(1).max(128),
  eventType: z.literal("ui.button.clicked"),
  clientTimeMs: z.number().int().finite(),
  uiSeq: z.number().int().min(0).max(1_000_000_000),
  actionId: z
    .string()
    .min(1)
    .max(128)
    .refine(isUiButtonActionId, { message: "Unsupported UI actionId" }),
  context: contextSchema,
  target: targetSchema.optional(),
  flushReason: optionalBounded(32),
});

const ingestBatchSchema = z.object({
  schemaVersion: z.literal("1"),
  clientSessionId: z.string().min(1).max(128),
  sentAtMs: z.number().int().finite(),
  events: z.array(ingestEventSchema).min(1).max(MAX_INGEST_BATCH_EVENTS),
});

interface RateBucket {
  windowStartMs: number;
  requests: number;
  events: number;
}

function createRateLimiter(input: {
  now: () => number;
  windowMs: number;
  maxRequests: number;
  maxEvents: number;
}) {
  const buckets = new Map<string, RateBucket>();

  return (userId: string, eventCount: number): boolean => {
    const t = input.now();
    // Opportunistically purge expired buckets if map grows.
    if (buckets.size > 2_000) {
      for (const [key, bucket] of buckets) {
        if (t - bucket.windowStartMs >= input.windowMs) buckets.delete(key);
      }
    }
    let bucket = buckets.get(userId);
    if (!bucket || t - bucket.windowStartMs >= input.windowMs) {
      bucket = { windowStartMs: t, requests: 0, events: 0 };
      buckets.set(userId, bucket);
    }
    if (bucket.requests + 1 > input.maxRequests || bucket.events + eventCount > input.maxEvents) {
      return false;
    }
    bucket.requests += 1;
    bucket.events += eventCount;
    return true;
  };
}

function trimTruncate(raw: string | undefined, maxBytes: number): string {
  const trimmed = raw?.trim();
  return trimmed ? truncateUtf8(trimmed, maxBytes).text : "";
}

/**
 * Ingest endpoint for frontend `ui.button.clicked` batches (`POST /api/telemetry/events`).
 * Requires a verified session cookie; forces `userId` and `env` server-side and hands
 * normalized events to the non-blocking `TelemetryBatcher`.
 */
export const telemetryIngestPlugin: FastifyPluginAsync<TelemetryIngestOptions> = async (app, options) => {
  const now = options.now ?? (() => Date.now());
  const allowUser = createRateLimiter({
    now,
    windowMs: options.rateWindowMs ?? DEFAULT_RATE_WINDOW_MS,
    maxRequests: options.maxRequestsPerWindow ?? DEFAULT_MAX_REQUESTS_PER_WINDOW,
    maxEvents: options.maxEventsPerWindow ?? DEFAULT_MAX_EVENTS_PER_WINDOW,
  });

  // Scoped to this plugin only so `navigator.sendBeacon` payloads sent as text/plain still parse as JSON.
  app.addContentTypeParser("text/plain", { parseAs: "string" }, (_request, body, done) => {
    try {
      const parsed: unknown = typeof body === "string" && body.length > 0 ? JSON.parse(body) : {};
      done(null, parsed);
    } catch {
      const err = Object.assign(new Error("Invalid JSON telemetry body"), { statusCode: 400 });
      done(err);
    }
  });

  app.post(
    "/api/telemetry/events",
    { config: { bodyLimit: MAX_INGEST_BODY_BYTES } },
    async (request, reply) => {
      if (options.mode === "off" || !options.batcher) {
        return reply.code(204).send();
      }

      const auth = await options.authenticate(request);
      if (!auth) {
        return reply.code(401).send({ error: "Unauthorized", code: "unauthorized" });
      }

      const parsed = ingestBatchSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid telemetry batch",
          code: "invalid_telemetry_batch",
        });
      }

      const batch = parsed.data;
      if (!allowUser(auth.user.id, batch.events.length)) {
        return reply.code(429).send({
          error: "Too many telemetry events",
          code: "rate_limited",
        });
      }

      const receivedAtMs = Math.trunc(now());
      const normalized: TelemetryEvent[] = batch.events.map((evt) => {
        const clientTimeMs = Math.trunc(evt.clientTimeMs);
        const timeMs =
          Math.abs(receivedAtMs - clientTimeMs) <= MAX_CLIENT_CLOCK_SKEW_MS
            ? clientTimeMs
            : receivedAtMs;

        const labelText = trimTruncate(evt.target?.label, MAX_UI_LABEL_BYTES);
        const targetIdText = trimTruncate(evt.target?.targetId, MAX_UI_TARGET_ID_BYTES);
        const fromValueText = trimTruncate(evt.target?.fromValue, MAX_UI_VALUE_BYTES);
        const toValueText = trimTruncate(evt.target?.toValue, MAX_UI_VALUE_BYTES);

        const actionSpec = UI_BUTTON_ACTIONS[evt.actionId];
        const fields: Record<string, string> = {
          event_source: "web_ui",
          client_session_id: batch.clientSessionId,
          ui_seq: String(evt.uiSeq),
          action_id: evt.actionId,
          target_entity: actionSpec.entity,
          target_action: actionSpec.action,
          ui_zone: evt.context.uiZone,
        };
        if (evt.context.routePattern) fields.route_pattern = evt.context.routePattern;
        if (evt.context.shellView) fields.shell_view = evt.context.shellView;
        if (targetIdText) fields.target_id = targetIdText;
        if (fromValueText) fields.from_value = fromValueText;
        if (toValueText) fields.to_value = toValueText;

        const payload: Record<string, unknown> = {
          client_time_ms: clientTimeMs,
          received_at_ms: receivedAtMs,
        };
        if (labelText) payload.element_label = labelText;
        if (targetIdText) payload.target_id = targetIdText;
        if (fromValueText) payload.from_value = fromValueText;
        if (toValueText) payload.to_value = toValueText;
        if (evt.flushReason) payload.flush_reason = evt.flushReason;

        return {
          eventId: evt.eventId,
          schemaVersion: "1",
          eventType: evt.eventType,
          timeMs,
          occurredAt: new Date(timeMs).toISOString(),
          env: options.env,
          userId: auth.user.id,
          workspaceId: evt.context.workspaceId ?? "",
          productSessionId: evt.context.productSessionId ?? "",
          opencodeSessionId: evt.context.opencodeSessionId ?? "",
          sandboxId: "",
          runtimePin: evt.context.runtimePin ?? "",
          turnId: null,
          opencodeSeq: 0,
          opencodeEventId: "",
          fields,
          payload,
        };
      });

      options.batcher.enqueue(normalized);
      return reply.code(202).send({ accepted: normalized.length });
    },
  );
};
