import { createHmac, createHash } from "node:crypto";
import type { CosConfig } from "./cos-config";

export class CosPreconditionError extends Error {
  constructor(message = "COS precondition failed") {
    super(message);
    this.name = "CosPreconditionError";
  }
}

export class CosHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "CosHttpError";
  }
}

export type CosObject = {
  body: string;
  etag: string | null;
};

type SignedHeaders = Record<string, string>;

function quoteCos(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function authorization(
  config: CosConfig,
  method: string,
  pathname: string,
  headers: SignedHeaders,
  subresource?: "versioning",
): string {
  const start = Math.floor(Date.now() / 1000);
  const keyTime = `${start};${start + 600}`;
  const signKey = createHmac("sha1", config.secretKey).update(keyTime).digest("hex");
  const headerMap = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const headerList = Object.keys(headerMap).sort();
  const httpHeaders = headerList
    .map((key) => `${key}=${quoteCos(headerMap[key])}`)
    .join("&");
  const query = subresource ? `${subresource}=` : "";
  const httpString = `${method.toLowerCase()}\n${pathname}\n${query}\n${httpHeaders}\n`;
  const sha1Http = createHash("sha1").update(httpString).digest("hex");
  const stringToSign = `sha1\n${keyTime}\n${sha1Http}\n`;
  const signature = createHmac("sha1", signKey).update(stringToSign).digest("hex");
  return [
    "q-sign-algorithm=sha1",
    `q-ak=${config.secretId}`,
    `q-sign-time=${keyTime}`,
    `q-key-time=${keyTime}`,
    `q-header-list=${headerList.join(";")}`,
    `q-url-param-list=${subresource ?? ""}`,
    `q-signature=${signature}`,
  ].join("&");
}

/**
 * Build the COS object host / signature Pathname / request URL.
 *
 * The signed Pathname must keep Unicode (and spaces) as UTF-8 code points;
 * percent-encoding that Pathname causes SignatureDoesNotMatch (pre failed on
 * `…/默认空间/.keep` when creating the AGS workspace marker). The HTTP URL
 * still percent-encodes each path segment for the wire request.
 */
function objectUrl(config: CosConfig, key: string): { host: string; pathname: string; href: string } {
  const host = `${config.bucket}.cos.${config.region}.myqcloud.com`;
  const normalized = key.replace(/^\/+/, "");
  const pathname = `/${normalized}`;
  const hrefPath = `/${normalized.split("/").map(encodeURIComponent).join("/")}`;
  return { host, pathname, href: `https://${host}${hrefPath}` };
}

function etagFrom(headers: Headers): string | null {
  const raw = headers.get("etag");
  return raw?.trim() || null;
}

const DEFAULT_COS_TIMEOUT_MS = 15_000;
const DEFAULT_COS_RETRY_DELAYS_MS = [150, 400] as const;
const RETRYABLE_COS_STATUSES = new Set([429, 500, 502, 503, 504]);

export async function cosFetchWithRetry(
  href: string,
  buildInit: () => RequestInit,
  options?: { maxRetries?: number; timeoutMs?: number; retryDelaysMs?: readonly number[] },
): Promise<Response> {
  const retryDelaysMs = options?.retryDelaysMs ?? DEFAULT_COS_RETRY_DELAYS_MS;
  const maxRetries = options?.maxRetries ?? retryDelaysMs.length;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_COS_TIMEOUT_MS;

  for (let attempt = 0; ; attempt += 1) {
    const init = buildInit();
    const timeoutSignal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    const signal =
      init.signal && timeoutSignal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([init.signal, timeoutSignal])
        : (init.signal ?? timeoutSignal);

    try {
      const response = await fetch(href, signal ? { ...init, signal } : init);
      if (!RETRYABLE_COS_STATUSES.has(response.status) || attempt >= maxRetries) {
        return response;
      }
      await response.arrayBuffer().catch(() => undefined);
    } catch (error) {
      if (attempt >= maxRetries) throw error;
    }

    const delayMs = retryDelaysMs[attempt] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 400;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function getObject(
  config: CosConfig,
  key: string,
): Promise<CosObject | null> {
  const { host, pathname, href } = objectUrl(config, key);
  const signed: SignedHeaders = { host };
  const response = await cosFetchWithRetry(href, () => ({
    method: "GET",
    headers: {
      Authorization: authorization(config, "GET", pathname, signed),
    },
  }));
  if (response.status === 404) {
    await response.arrayBuffer().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new CosHttpError(response.status, detail.slice(0, 400) || `COS GET ${response.status}`);
  }
  return { body: await response.text(), etag: etagFrom(response.headers) };
}

export async function putObject(
  config: CosConfig,
  key: string,
  body: string,
  options?: { ifMatch?: string | null; ifNoneMatch?: string },
): Promise<string | null> {
  const { host, pathname, href } = objectUrl(config, key);
  const signed: SignedHeaders = {
    host,
    "content-type": "application/json",
  };
  if (options?.ifMatch) signed["if-match"] = options.ifMatch;
  if (options?.ifNoneMatch) signed["if-none-match"] = options.ifNoneMatch;
  const response = await cosFetchWithRetry(href, () => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: authorization(config, "PUT", pathname, signed),
    };
    if (options?.ifMatch) headers["If-Match"] = options.ifMatch;
    if (options?.ifNoneMatch) headers["If-None-Match"] = options.ifNoneMatch;
    return { method: "PUT", headers, body };
  });
  if (response.status === 412) {
    await response.arrayBuffer().catch(() => undefined);
    throw new CosPreconditionError();
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new CosHttpError(response.status, detail.slice(0, 400) || `COS PUT ${response.status}`);
  }
  await response.arrayBuffer().catch(() => undefined);
  return etagFrom(response.headers);
}

export async function deleteObject(config: CosConfig, key: string): Promise<void> {
  const { host, pathname, href } = objectUrl(config, key);
  const signed: SignedHeaders = { host };
  const response = await cosFetchWithRetry(href, () => ({
    method: "DELETE",
    headers: {
      Authorization: authorization(config, "DELETE", pathname, signed),
    },
  }));
  if (response.status === 404) {
    await response.arrayBuffer().catch(() => undefined);
    return;
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new CosHttpError(response.status, detail.slice(0, 400) || `COS DELETE ${response.status}`);
  }
  await response.arrayBuffer().catch(() => undefined);
}

/** Binary download (e.g. sandbox checkpoint archives). Returns null when the object does not exist. */
export async function getObjectBytes(config: CosConfig, key: string): Promise<Buffer | null> {
  const { host, pathname, href } = objectUrl(config, key);
  const signed: SignedHeaders = { host };
  const response = await cosFetchWithRetry(href, () => ({
    method: "GET",
    headers: { Authorization: authorization(config, "GET", pathname, signed) },
  }));
  if (response.status === 404) {
    await response.arrayBuffer().catch(() => undefined);
    return null;
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new CosHttpError(response.status, detail.slice(0, 400) || `COS GET ${response.status}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

// COS ignores x-cos-forbid-overwrite on versioned buckets. Reject uploads
// unless the bucket confirms it has never enabled versioning.
async function requireUnversionedBucket(config: CosConfig): Promise<void> {
  const { host, href } = objectUrl(config, "");
  const response = await cosFetchWithRetry(href + "?versioning", () => ({
    method: "GET",
    headers: { Authorization: authorization(config, "GET", "/", { host }, "versioning") },
  }));
  const xml = await response.text();
  if (!response.ok || !/^\s*(?:<\?xml[^>]*>\s*)?<VersioningConfiguration(?:\s+xmlns="[^"]*")?\s*(?:\/>|>\s*<\/VersioningConfiguration>)\s*$/.test(xml)) {
    throw new Error("Cannot guarantee create-only writes for this COS bucket");
  }
}

/** Binary upload with an explicit content type. */
export async function putObjectBytes(
  config: CosConfig,
  key: string,
  body: Uint8Array,
  contentType = "application/octet-stream",
  options?: { createOnly?: boolean },
): Promise<string | null> {
  const { host, pathname, href } = objectUrl(config, key);
  const signed: SignedHeaders = { host, "content-type": contentType };
  if (options?.createOnly) {
    await requireUnversionedBucket(config);
    signed["x-cos-forbid-overwrite"] = "true";
  }
  // fetch() wants an ArrayBuffer-backed view; Buffers may sit on a shared pool.
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  const response = await cosFetchWithRetry(href, () => ({
    method: "PUT",
    headers: {
      "Content-Type": contentType,
      ...(options?.createOnly ? { "x-cos-forbid-overwrite": "true" } : {}),
      Authorization: authorization(config, "PUT", pathname, signed),
    },
    body: bytes,
  }));
  if (options?.createOnly && (response.status === 409 || response.status === 412)) {
    await response.arrayBuffer().catch(() => undefined);
    throw new CosPreconditionError();
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new CosHttpError(response.status, detail.slice(0, 400) || `COS PUT ${response.status}`);
  }
  await response.arrayBuffer().catch(() => undefined);
  return etagFrom(response.headers);
}
