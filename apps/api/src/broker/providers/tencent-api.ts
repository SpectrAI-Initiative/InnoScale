import crypto from "crypto";

/**
 * Minimal Tencent Cloud API 3.0 client (TC3-HMAC-SHA256), so the broker does
 * not pull a per-product SDK into the shared package.json. Same signing as
 * scripts/ssm-env.sh.
 */
export interface TencentCredentials {
  secretId: string;
  secretKey: string;
}

export class TencentApiError extends Error {
  constructor(
    readonly action: string,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(`${action} failed: ${code}: ${message}`);
    this.name = "TencentApiError";
  }
}

function sha256Hex(data: string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

export function tc3Authorization(options: {
  credentials: TencentCredentials;
  service: string;
  host: string;
  payload: string;
  timestamp: number;
}): string {
  const { credentials, service, host, payload, timestamp } = options;
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalRequest = [
    "POST",
    "/",
    "",
    `content-type:application/json; charset=utf-8\nhost:${host}\n`,
    "content-type;host",
    sha256Hex(payload),
  ].join("\n");
  const scope = `${date}/${service}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(timestamp), scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(`TC3${credentials.secretKey}`, date), service), "tc3_request");
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  return `TC3-HMAC-SHA256 Credential=${credentials.secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`;
}

export interface TencentApiClientOptions {
  credentials: TencentCredentials;
  service: string;
  version: string;
  region: string;
  host?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class TencentApiClient {
  private readonly host: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: TencentApiClientOptions) {
    this.host = options.host ?? `${options.service}.tencentcloudapi.com`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async call<T = Record<string, unknown>>(action: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<T> {
    const payload = JSON.stringify(params);
    const timestamp = Math.floor(this.now() / 1000);
    const response = await this.fetchImpl(`https://${this.host}`, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: tc3Authorization({
          credentials: this.options.credentials,
          service: this.options.service,
          host: this.host,
          payload,
          timestamp,
        }),
        "Content-Type": "application/json; charset=utf-8",
        Host: this.host,
        "X-TC-Action": action,
        "X-TC-Timestamp": String(timestamp),
        "X-TC-Version": this.options.version,
        "X-TC-Region": this.options.region,
      },
      body: payload,
    });
    const body = (await response.json()) as { Response?: Record<string, unknown> & { Error?: { Code: string; Message: string }; RequestId?: string } };
    const result = body.Response;
    if (!result) throw new TencentApiError(action, `HTTP${response.status}`, "empty response");
    if (result.Error) throw new TencentApiError(action, result.Error.Code, result.Error.Message, result.RequestId);
    return result as T;
  }
}
