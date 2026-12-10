import { describe, expect, it } from "vitest";
import { encodeClsLogGroupList, telemetryEventToClsLog } from "./cls-protobuf";
import type { TelemetryEvent } from "./types";

interface DecodedFields {
  varints: Map<number, bigint[]>;
  bytes: Map<number, Buffer[]>;
}

function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = BigInt(buf[pos]!);
    pos += 1;
    result |= (byte & 0x7fn) << shift;
    if ((byte & 0x80n) === 0n) {
      return { value: result, next: pos };
    }
    shift += 7n;
  }
  throw new Error("Truncated varint");
}

function decodeProto(buf: Buffer): DecodedFields {
  const varints = new Map<number, bigint[]>();
  const bytes = new Map<number, Buffer[]>();
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (wireType === 0) {
      const val = readVarint(buf, pos);
      pos = val.next;
      const list = varints.get(fieldNumber) ?? [];
      list.push(val.value);
      varints.set(fieldNumber, list);
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const end = pos + Number(len.value);
      const slice = buf.subarray(pos, end);
      pos = end;
      const list = bytes.get(fieldNumber) ?? [];
      list.push(slice);
      bytes.set(fieldNumber, list);
    } else {
      throw new Error(`Unsupported wireType ${wireType}`);
    }
  }
  return { varints, bytes };
}

describe("cls-protobuf", () => {
  it("encodes LogGroupList with 64-bit timestamps, UTF-8 text, and non-underscore keys", () => {
    const event: TelemetryEvent = {
      eventId: "oc_1:42:agent.prompt.submitted",
      schemaVersion: "1",
      eventType: "agent.prompt.submitted",
      timeMs: 1_796_889_600_123,
      occurredAt: "2026-12-10T08:00:00.123Z",
      env: "daily",
      userId: "user_1",
      workspaceId: "ws_1",
      productSessionId: "prod_1",
      opencodeSessionId: "oc_1",
      sandboxId: "sbx_1",
      runtimePin: "2.1.4",
      turnId: "turn_1",
      opencodeSeq: 42,
      opencodeEventId: "evt_42",
      fields: {
        prompt_bytes: "12",
        _internal_ignored: "should-never-appear",
      },
      payload: { prompt_text: "你好世界" },
    };

    const encoded = encodeClsLogGroupList([
      {
        logs: [telemetryEventToClsLog(event)],
        filename: "innoscale-api",
        source: "10.0.0.1",
        logTags: [{ key: "env", value: "daily" }],
      },
    ]);

    const root = decodeProto(Buffer.from(encoded));
    const groupBuf = root.bytes.get(1)?.[0];
    expect(groupBuf).toBeDefined();

    const group = decodeProto(groupBuf!);
    expect(group.bytes.get(3)?.[0]?.toString("utf8")).toBe("innoscale-api");
    expect(group.bytes.get(4)?.[0]?.toString("utf8")).toBe("10.0.0.1");

    const tagBuf = group.bytes.get(5)?.[0];
    const tag = decodeProto(tagBuf!);
    expect(tag.bytes.get(1)?.[0]?.toString("utf8")).toBe("env");
    expect(tag.bytes.get(2)?.[0]?.toString("utf8")).toBe("daily");

    const logBuf = group.bytes.get(1)?.[0];
    const log = decodeProto(logBuf!);
    expect(log.varints.get(1)?.[0]).toBe(1_796_889_600_123n);

    const kvs = (log.bytes.get(2) ?? []).map((item) => {
      const kv = decodeProto(item);
      return [
        kv.bytes.get(1)?.[0]?.toString("utf8") ?? "",
        kv.bytes.get(2)?.[0]?.toString("utf8") ?? "",
      ] as const;
    });
    const map = Object.fromEntries(kvs);
    expect(map.event_id).toBe("oc_1:42:agent.prompt.submitted");
    expect(map.turn_id).toBe("turn_1");
    expect(map.prompt_bytes).toBe("12");
    expect(map._internal_ignored).toBeUndefined();
    expect(JSON.parse(map.payload_json!)).toEqual({ prompt_text: "你好世界" });
  });
});
