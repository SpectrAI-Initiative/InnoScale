import type { TelemetryEvent } from "./types";

export interface ClsLogContent {
  key: string;
  value: string;
}

export interface ClsLogTag {
  key: string;
  value: string;
}

export interface ClsLog {
  timeMs: number;
  contents: ClsLogContent[];
}

export interface ClsLogGroup {
  logs: ClsLog[];
  filename?: string;
  source?: string;
  logTags?: ClsLogTag[];
}

const RESERVED_KEYS = new Set([
  "event_id",
  "schema_version",
  "event_type",
  "occurred_at",
  "env",
  "user_id",
  "workspace_id",
  "product_session_id",
  "opencode_session_id",
  "sandbox_id",
  "runtime_pin",
  "turn_id",
  "opencode_seq",
  "opencode_event_id",
  "payload_json",
]);

function encodeVarint(value: number | bigint): Buffer {
  let n = typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(Math.trunc(value)));
  const bytes: number[] = [];
  while (n >= 0x80n) {
    bytes.push(Number(n & 0x7fn) | 0x80);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeTag(fieldNumber: number, wireType: 0 | 2): Buffer {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeBytesField(fieldNumber: number, data: Buffer): Buffer {
  return Buffer.concat([encodeTag(fieldNumber, 2), encodeVarint(data.byteLength), data]);
}

function encodeStringField(fieldNumber: number, value: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(value, "utf8"));
}

function encodeKeyValue(key: string, value: string): Buffer {
  return Buffer.concat([encodeStringField(1, key), encodeStringField(2, value)]);
}

function encodeLog(log: ClsLog): Buffer {
  const parts: Buffer[] = [encodeTag(1, 0), encodeVarint(log.timeMs)];
  for (const item of log.contents) {
    parts.push(encodeBytesField(2, encodeKeyValue(item.key, item.value)));
  }
  return Buffer.concat(parts);
}

function encodeLogGroup(group: ClsLogGroup): Buffer {
  const parts: Buffer[] = [];
  for (const log of group.logs) {
    parts.push(encodeBytesField(1, encodeLog(log)));
  }
  if (group.filename) {
    parts.push(encodeStringField(3, group.filename));
  }
  if (group.source) {
    parts.push(encodeStringField(4, group.source));
  }
  for (const tag of group.logTags ?? []) {
    parts.push(encodeBytesField(5, encodeKeyValue(tag.key, tag.value)));
  }
  return Buffer.concat(parts);
}

/**
 * Encodes one or more `ClsLogGroup` entries into Tencent Cloud CLS
 * `cls.LogGroupList` protobuf wire bytes.
 */
export function encodeClsLogGroupList(groups: ClsLogGroup[]): Uint8Array {
  const parts: Buffer[] = [];
  for (const group of groups) {
    parts.push(encodeBytesField(1, encodeLogGroup(group)));
  }
  const combined = Buffer.concat(parts);
  const out = new Uint8Array(combined.byteLength);
  out.set(combined);
  return out;
}

export function telemetryEventToClsLog(event: TelemetryEvent): ClsLog {
  const contents: ClsLogContent[] = [
    { key: "event_id", value: event.eventId },
    { key: "schema_version", value: event.schemaVersion },
    { key: "event_type", value: event.eventType },
    { key: "occurred_at", value: event.occurredAt },
    { key: "env", value: event.env },
    { key: "user_id", value: event.userId },
    { key: "workspace_id", value: event.workspaceId },
    { key: "product_session_id", value: event.productSessionId },
    { key: "opencode_session_id", value: event.opencodeSessionId },
    { key: "sandbox_id", value: event.sandboxId },
    { key: "runtime_pin", value: event.runtimePin },
    { key: "turn_id", value: event.turnId ?? "" },
    { key: "opencode_seq", value: String(event.opencodeSeq) },
    { key: "opencode_event_id", value: event.opencodeEventId },
  ];

  for (const [key, value] of Object.entries(event.fields)) {
    if (!key || key.startsWith("_") || RESERVED_KEYS.has(key)) continue;
    contents.push({ key, value });
  }

  contents.push({ key: "payload_json", value: JSON.stringify(event.payload) });
  return { timeMs: event.timeMs, contents };
}
