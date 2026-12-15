/* global fetch, AbortSignal */
/**
 * Shared helpers for dev scripts that call Tencent Cloud API 3.0 (TC3-HMAC-SHA256).
 * Zero external dependencies. Never logs or returns secret values.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

/** Parses a dotenv-style file into a plain object; returns {} when missing. */
export function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const map = {};
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    map[match[1]] = match[2].replace(/^["']|["']$/g, "").trim();
  }
  return map;
}

function parseCsvCredentials(csvPath) {
  const lines = fs
    .readFileSync(csvPath, "utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  if (lines.length < 2) {
    throw new Error(`CSV credential file has no data row: ${csvPath}`);
  }
  const splitRow = (row) => row.split(",").map((cell) => cell.trim().replace(/^"|"$/g, ""));
  const headers = splitRow(lines[0]).map((h) => h.toLowerCase());
  const values = splitRow(lines[1]);
  const idIndex = headers.indexOf("secretid");
  const keyIndex = headers.indexOf("secretkey");
  if (idIndex < 0 || keyIndex < 0) {
    throw new Error(`Missing SecretId/SecretKey columns in ${csvPath}`);
  }
  const secretId = values[idIndex]?.trim();
  const secretKey = values[keyIndex]?.trim();
  if (!secretId || !secretKey) {
    throw new Error(`Empty SecretId/SecretKey in ${csvPath}`);
  }
  return { secretId, secretKey, source: path.basename(csvPath) };
}

/**
 * Resolves CAM credentials. Order:
 * 1. CLS_READ_SECRET_ID / CLS_READ_SECRET_KEY (recommended read-only key)
 * 2. TENCENTCLOUD_SECRET_ID / TENCENTCLOUD_SECRET_KEY
 * 3. <repoRoot>/../SecretKey.csv
 * 4. ~/Desktop/SecretKey.csv
 */
export function resolveCredentials(repoRoot) {
  const pairs = [
    ["CLS_READ_SECRET_ID", "CLS_READ_SECRET_KEY"],
    ["TENCENTCLOUD_SECRET_ID", "TENCENTCLOUD_SECRET_KEY"],
  ];
  for (const [idVar, keyVar] of pairs) {
    const secretId = process.env[idVar]?.trim();
    const secretKey = process.env[keyVar]?.trim();
    if (secretId && secretKey) return { secretId, secretKey, source: `env:${idVar}` };
  }
  const candidates = [
    path.resolve(repoRoot, "..", "SecretKey.csv"),
    path.join(os.homedir(), "Desktop", "SecretKey.csv"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return parseCsvCredentials(candidate);
  }
  throw new Error(
    "Missing Tencent Cloud CAM credentials: set CLS_READ_SECRET_ID/CLS_READ_SECRET_KEY or TENCENTCLOUD_SECRET_ID/TENCENTCLOUD_SECRET_KEY, or provide ../SecretKey.csv or Desktop/SecretKey.csv.",
  );
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key, message) {
  return crypto.createHmac("sha256", key).update(message).digest();
}

/** Calls a Tencent Cloud API 3.0 action and returns `Response` (throws on `Response.Error`). */
export async function callTencentCloudApi({
  host,
  service,
  version,
  action,
  region,
  secretId,
  secretKey,
  payload,
  timeoutMs = 20_000,
}) {
  const body = JSON.stringify(payload ?? {});
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-tc-action:${action.toLowerCase()}\n`;
  const signedHeaders = "content-type;host;x-tc-action";
  const canonicalRequest = `POST\n/\n\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(body)}`;
  const credentialScope = `${date}/${service}/tc3_request`;
  const stringToSign = `TC3-HMAC-SHA256\n${timestamp}\n${credentialScope}\n${sha256Hex(canonicalRequest)}`;
  const secretDate = hmacSha256(`TC3${secretKey}`, date);
  const secretService = hmacSha256(secretDate, service);
  const secretSigning = hmacSha256(secretService, "tc3_request");
  const signature = crypto.createHmac("sha256", secretSigning).update(stringToSign).digest("hex");

  const headers = {
    Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    "Content-Type": contentType,
    Host: host,
    "X-TC-Action": action,
    "X-TC-Timestamp": String(timestamp),
    "X-TC-Version": version,
  };
  if (region) headers["X-TC-Region"] = region;

  const res = await fetch(`https://${host}`, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  const response = data?.Response;
  if (!response) {
    throw new Error(`${action} returned unexpected payload (HTTP ${res.status})`);
  }
  if (response.Error) {
    const err = new Error(`${action} failed [${response.Error.Code}]: ${response.Error.Message}`);
    err.code = response.Error.Code;
    throw err;
  }
  return response;
}

/** Convenience wrapper for CLS API (`cls.tencentcloudapi.com`, version 2020-10-16). */
export function callClsApi({ action, region, credentials, payload }) {
  return callTencentCloudApi({
    host: "cls.tencentcloudapi.com",
    service: "cls",
    version: "2020-10-16",
    action,
    region,
    secretId: credentials.secretId,
    secretKey: credentials.secretKey,
    payload,
  });
}
