import { createHash, createHmac } from "node:crypto";
import type { ClsTargetConfig } from "./config";
import { encodeClsLogGroupList, telemetryEventToClsLog, type ClsLog } from "./cls-protobuf";
import type { TelemetryEvent } from "./types";

export const MAX_CLS_BATCH_LOGS = 500;
export const MAX_CLS_BATCH_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CLS_TIMEOUT_MS = 10_000;

export class ClsHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly requestId?: string,
  ) {
    super(message);
    this.name = "ClsHttpError";
  }
}

export interface ClsClientOptions {
  target: ClsTargetConfig;
  source?: string;
  filename?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

export interface ClsUploader {
  uploadEvents(events: TelemetryEvent[]): Promise<void>;
}

function quoteCls(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function clsAuthorization(input: {
  secretId: string;
  secretKey: string;
  method: string;
  path: string;
  params?: Record<string, string>;
  headers: Record<string, string>;
  nowSec: number;
}): string {
  const keyTime = `${input.nowSec};${input.nowSec + 600}`;
  const signKey = createHmac("sha1", input.secretKey).update(keyTime).digest("hex");

  const paramMap = Object.fromEntries(
    Object.entries(input.params ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const paramList = Object.keys(paramMap).sort();
  const httpParams = paramList.map((k) => `${k}=${quoteCls(paramMap[k]!)}`).join("&");

  const headerMap = Object.fromEntries(
    Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const headerList = Object.keys(headerMap).sort();
  const httpHeaders = headerList.map((k) => `${k}=${quoteCls(headerMap[k]!)}`).join("&");

  const httpString = `${input.method.toLowerCase()}\n${input.path}\n${httpParams}\n${httpHeaders}\n`;
  const sha1Http = createHash("sha1").update(httpString).digest("hex");
  const stringToSign = `sha1\n${keyTime}\n${sha1Http}\n`;
  const signature = createHmac("sha1", signKey).update(stringToSign).digest("hex");

  return [
    "q-sign-algorithm=sha1",
    `q-ak=${input.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList.join(";")}`,
    `q-url-param-list=${paramList.join(";")}`,
    `q-signature=${signature}`,
  ].join("&");
}

function estimateClsLogBytes(log: ClsLog): number {
  let bytes = 16;
  for (const item of log.contents) {
    bytes += Buffer.byteLength(item.key, "utf8") + Buffer.byteLength(item.value, "utf8") + 12;
  }
  return bytes;
}

export function chunkClsLogs(
  logs: ClsLog[],
  options?: {
    maxLogs?: number;
    maxBytes?: number;
    filename?: string;
    source?: string;
    logTags?: Array<{ key: string; value: string }>;
  },
): Uint8Array[] {
  const maxLogs = options?.maxLogs ?? MAX_CLS_BATCH_LOGS;
  const maxBytes = options?.maxBytes ?? MAX_CLS_BATCH_BYTES;
  const batches: Uint8Array[] = [];

  let current: ClsLog[] = [];
  let estimatedBytes = 64;

  const flush = () => {
    if (current.length === 0) return;
    let payload = encodeClsLogGroupList([
      {
        logs: current,
        filename: options?.filename,
        source: options?.source,
        logTags: options?.logTags,
      },
    ]);
    while (payload.byteLength > maxBytes && current.length > 1) {
      const overflow = current.pop()!;
      payload = encodeClsLogGroupList([
        {
          logs: current,
          filename: options?.filename,
          source: options?.source,
          logTags: options?.logTags,
        },
      ]);
      batches.push(payload);
      current = [overflow];
      estimatedBytes = 64 + estimateClsLogBytes(overflow);
      payload = encodeClsLogGroupList([
        {
          logs: current,
          filename: options?.filename,
          source: options?.source,
          logTags: options?.logTags,
        },
      ]);
    }
    batches.push(payload);
    current = [];
    estimatedBytes = 64;
  };

  for (const log of logs) {
    const logBytes = estimateClsLogBytes(log);
    if (
      current.length > 0
      && (current.length >= maxLogs || estimatedBytes + logBytes > Math.floor(maxBytes * 0.9))
    ) {
      flush();
    }
    current.push(log);
    estimatedBytes += logBytes;
  }

  flush();
  return batches;
}

export function createClsClient(options: ClsClientOptions): ClsUploader {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMs ?? DEFAULT_CLS_TIMEOUT_MS;
  const { target } = options;

  return {
    async uploadEvents(events: TelemetryEvent[]): Promise<void> {
      if (events.length === 0) return;

      const logs = events.map(telemetryEventToClsLog);
      const envTag = events[0]?.env;
      const payloads = chunkClsLogs(logs, {
        filename: options.filename ?? "innoscale-api",
        source: options.source,
        logTags: envTag ? [{ key: "env", value: envTag }] : undefined,
      });

      const pathname = "/structuredlog";
      const url = `${target.baseUrl}${pathname}?topic_id=${encodeURIComponent(target.topicId)}`;

      for (const body of payloads) {
        const nowSec = Math.floor(now().getTime() / 1000);
        const authorization = clsAuthorization({
          secretId: target.secretId,
          secretKey: target.secretKey,
          method: "POST",
          path: pathname,
          params: { topic_id: target.topicId },
          headers: {
            "content-type": "application/x-protobuf",
            host: target.host,
          },
          nowSec,
        });

        const bytes = new Uint8Array(body.byteLength);
        bytes.set(body);

        const response = await fetchImpl(url, {
          method: "POST",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            "Content-Type": "application/x-protobuf",
            Authorization: authorization,
          },
          body: bytes,
        });

        if (!response.ok) {
          const requestId = response.headers.get("x-cls-requestid") ?? undefined;
          const detail = await response.text().catch(() => "");
          throw new ClsHttpError(
            response.status,
            detail.slice(0, 400) || `CLS POST ${response.status}`,
            requestId,
          );
        }
        await response.arrayBuffer().catch(() => undefined);
      }
    },
  };
}
