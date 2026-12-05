import { createHash, createHmac } from "node:crypto";

const SERVICE = "tokenhub";
const HOST = "tokenhub.tencentcloudapi.com";
const VERSION = "2026-03-22";
const DEFAULT_REGION = "ap-guangzhou";
/** TokenHub 文档：单主账号单地域默认上限；Coding/Token Plan Key 不计入。 */
export const TOKENHUB_API_KEY_DEFAULT_QUOTA = 200;

export type TokenHubCamConfig = {
  secretId: string;
  secretKey: string;
  region: string;
  quota: number;
};

export function tokenHubCamConfig(): TokenHubCamConfig | null {
  const secretId = (process.env.TOKENHUB_SECRET_ID || process.env.TENCENTCLOUD_SECRET_ID || "").trim();
  const secretKey = (process.env.TOKENHUB_SECRET_KEY || process.env.TENCENTCLOUD_SECRET_KEY || "").trim();
  if (!secretId || !secretKey) return null;
  const quotaRaw = (process.env.TOKENHUB_API_KEY_QUOTA || String(TOKENHUB_API_KEY_DEFAULT_QUOTA)).trim();
  const quota = Number(quotaRaw);
  if (!Number.isInteger(quota) || quota < 1) {
    throw new Error("TOKENHUB_API_KEY_QUOTA must be a positive integer");
  }
  return {
    secretId,
    secretKey,
    region: (process.env.TOKENHUB_REGION || DEFAULT_REGION).trim() || DEFAULT_REGION,
    quota,
  };
}

export function isTokenHubProvisioningConfigured(): boolean {
  return tokenHubCamConfig() !== null;
}

type TokenHubErrorBody = {
  Response?: { Error?: { Code?: string; Message?: string }; RequestId?: string };
};

export class TokenHubApiError extends Error {
  readonly code: string;
  readonly requestId?: string;
  constructor(code: string, message: string, requestId?: string) {
    super(message);
    this.name = "TokenHubApiError";
    this.code = code;
    this.requestId = requestId;
  }
}

function sha256Hex(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key: string | Buffer, value: string) {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

async function callTokenHub<T>(action: string, payload: Record<string, unknown>): Promise<T> {
  const config = tokenHubCamConfig();
  if (!config) throw new Error("TokenHub CAM credentials are not configured");

  // Tencent Cloud API 3.0 (TC3) — not AWS SigV4.
  // CredentialScope is date/service/tc3_request (3 segments). Region is only X-TC-Region.
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const body = JSON.stringify(payload);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${HOST}\n`;
  const signedHeaders = "content-type;host";
  const canonicalRequest = ["POST", "/", "", canonicalHeaders, signedHeaders, sha256Hex(body)].join("\n");
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = ["TC3-HMAC-SHA256", String(timestamp), credentialScope, sha256Hex(canonicalRequest)].join("\n");
  const secretDate = hmac(`TC3${config.secretKey}`, date);
  const secretService = hmac(secretDate, SERVICE);
  const secretSigning = hmac(secretService, "tc3_request");
  const signature = createHmac("sha256", secretSigning).update(stringToSign, "utf8").digest("hex");
  const authorization =
    `TC3-HMAC-SHA256 Credential=${config.secretId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const response = await fetch(`https://${HOST}`, {
    method: "POST",
    headers: {
      Authorization: authorization,
      "Content-Type": "application/json; charset=utf-8",
      Host: HOST,
      "X-TC-Action": action,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": VERSION,
      "X-TC-Region": config.region,
    },
    body,
  });
  const json = (await response.json()) as TokenHubErrorBody & { Response?: T & { Error?: { Code?: string; Message?: string }; RequestId?: string } };
  const error = json.Response?.Error;
  if (error?.Code) {
    throw new TokenHubApiError(error.Code, error.Message || error.Code, json.Response?.RequestId);
  }
  if (!response.ok || !json.Response) {
    throw new TokenHubApiError("HttpError", `TokenHub ${action} failed with HTTP ${response.status}`);
  }
  return json.Response;
}

export async function describeTokenHubApiKeyCount(): Promise<number> {
  const response = await callTokenHub<{ TotalCount?: number }>("DescribeApiKeyList", {
    Platform: "maas",
    Offset: 0,
    Limit: 1,
  });
  return Number(response.TotalCount ?? 0);
}

export async function createTokenHubApiKey(input: {
  name: string;
  remark?: string;
}): Promise<{ apiKeyId: string; apiKey: string; region: string }> {
  const config = tokenHubCamConfig();
  if (!config) throw new Error("TokenHub CAM credentials are not configured");

  const used = await describeTokenHubApiKeyCount();
  if (used >= config.quota) {
    throw new TokenHubApiError(
      "LimitExceeded.ApiKeyQuota",
      `TokenHub API key quota reached (${used}/${config.quota} per main account per region). Submit a Tencent Cloud ticket to raise the limit.`,
    );
  }

  const created = await callTokenHub<{ ApiKeyId: string }>("CreateApiKey", {
    ApiKeyName: input.name,
    Platform: "maas",
    BindType: "all",
    Status: "enable",
    Remark: input.remark || "",
  });
  const detail = await callTokenHub<{ ApiKeyId: string; ApiKey: string }>("DescribeApiKey", {
    Platform: "maas",
    ApiKeyId: created.ApiKeyId,
  });
  if (!detail.ApiKey?.startsWith("sk-")) {
    throw new TokenHubApiError("InvalidApiKey", "DescribeApiKey did not return a plaintext sk- secret");
  }
  return { apiKeyId: detail.ApiKeyId, apiKey: detail.ApiKey, region: config.region };
}
