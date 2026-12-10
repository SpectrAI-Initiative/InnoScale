import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { chunkClsLogs, clsAuthorization, ClsHttpError, createClsClient } from "./cls-client";
import { telemetryEventToClsLog } from "./cls-protobuf";
import type { TelemetryEvent } from "./types";

function makeEvent(seq: number, payloadText = "hello"): TelemetryEvent {
  return {
    eventId: `oc_1:${seq}:agent.prompt.submitted`,
    schemaVersion: "1",
    eventType: "agent.prompt.submitted",
    timeMs: 1_796_889_600_000 + seq,
    occurredAt: "2026-12-10T08:00:00.000Z",
    env: "daily",
    userId: "user_1",
    workspaceId: "ws_1",
    productSessionId: "prod_1",
    opencodeSessionId: "oc_1",
    sandboxId: "sbx_1",
    runtimePin: "2.1.4",
    turnId: "turn_1",
    opencodeSeq: seq,
    opencodeEventId: `evt_${seq}`,
    fields: { prompt_bytes: String(payloadText.length) },
    payload: { prompt_text: payloadText },
  };
}

describe("clsAuthorization", () => {
  it("computes Tencent CLS q-sign SHA1 signature with sorted headers and topic_id param", () => {
    const auth = clsAuthorization({
      secretId: "AKIDtest",
      secretKey: "SecretKeyTest",
      method: "POST",
      path: "/structuredlog",
      params: { topic_id: "topic-123" },
      headers: {
        host: "ap-shanghai.cls.tencentcs.com",
        "content-type": "application/x-protobuf",
      },
      nowSec: 1_700_000_000,
    });

    const keyTime = "1700000000;1700000600";
    const signKey = createHmac("sha1", "SecretKeyTest").update(keyTime).digest("hex");
    const httpString =
      "post\n/structuredlog\ntopic_id=topic-123\ncontent-type=application%2Fx-protobuf&host=ap-shanghai.cls.tencentcs.com\n";
    const sha1Http = createHash("sha1").update(httpString).digest("hex");
    const expectedSig = createHmac("sha1", signKey)
      .update(`sha1\n${keyTime}\n${sha1Http}\n`)
      .digest("hex");

    expect(auth).toBe(
      `q-sign-algorithm=sha1&q-ak=AKIDtest&q-sign-time=${keyTime}&q-key-time=${keyTime}`
      + `&q-header-list=content-type;host&q-url-param-list=topic_id&q-signature=${expectedSig}`,
    );
  });
});

describe("chunkClsLogs", () => {
  it("splits logs by maxLogs and maxBytes", () => {
    const logs = Array.from({ length: 5 }, (_, i) => telemetryEventToClsLog(makeEvent(i + 1, "x".repeat(400))));
    const byCount = chunkClsLogs(logs, { maxLogs: 2, maxBytes: 1024 * 1024 });
    expect(byCount).toHaveLength(3);

    const byBytes = chunkClsLogs(logs, { maxLogs: 100, maxBytes: 1200 });
    expect(byBytes.length).toBeGreaterThan(1);
    for (const chunk of byBytes) {
      expect(chunk.byteLength).toBeLessThanOrEqual(1200);
    }
  });
});

describe("createClsClient", () => {
  it("posts protobuf payload to /structuredlog with authorization header", async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://ap-shanghai.cls.tencentcs.com/structuredlog?topic_id=topic-1");
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers["Content-Type"]).toBe("application/x-protobuf");
      expect(headers.Authorization).toMatch(/^q-sign-algorithm=sha1&q-ak=sid&/);
      expect(init?.body).toBeInstanceOf(Uint8Array);
      return new Response("", { status: 200 });
    });

    const client = createClsClient({
      target: {
        scheme: "https",
        host: "ap-shanghai.cls.tencentcs.com",
        baseUrl: "https://ap-shanghai.cls.tencentcs.com",
        topicId: "topic-1",
        secretId: "sid",
        secretKey: "skey",
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => new Date("2026-12-10T08:00:00.000Z"),
    });

    await client.uploadEvents([makeEvent(1), makeEvent(2)]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws ClsHttpError on non-2xx response", async () => {
    const fetchMock = vi.fn(async () =>
      new Response("InvalidTopic", { status: 400, headers: { "x-cls-requestid": "req-9" } }),
    );
    const client = createClsClient({
      target: {
        scheme: "https",
        host: "ap-shanghai.cls.tencentcs.com",
        baseUrl: "https://ap-shanghai.cls.tencentcs.com",
        topicId: "bad",
        secretId: "sid",
        secretKey: "skey",
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await expect(client.uploadEvents([makeEvent(1)])).rejects.toMatchObject({
      name: "ClsHttpError",
      status: 400,
      requestId: "req-9",
    } satisfies Partial<ClsHttpError>);
  });
});
