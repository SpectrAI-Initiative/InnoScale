import crypto from "node:crypto";

/**
 * Per-sandbox credentials (Sandbox 需求 §5.7, OpenCode 需求 §2.3, 对话生命周期验收 S7).
 *
 * A sandbox never receives a platform secret. It gets:
 * - a relay token signed with RELAY_KEY, naming this sandbox and user and
 *   carrying an expiry. The Relay accepts it only while that sandbox is live,
 *   so it dies with the sandbox and cannot be replayed after release;
 * - its own OpenCode basic-auth password, derived from OPENCODE_PASSWORD and
 *   the sandbox id, so one sandbox's password opens no other sandbox.
 *
 * `keyId` names the generation of the platform keys. A sandbox created under
 * another generation (a key was rotated) or past its expiry is replaced on the
 * next continue, from its checkpoint.
 */
export interface SandboxCredentials {
  keyId: string;
  ttlSec: number;
  envFor(sandbox: { id: string; userId: string; createdAt: string }): Record<string, string>;
}

export interface RelayClaims {
  /** Sandbox id. */
  sid: string;
  /** User id. */
  uid: string;
  /** Expiry, seconds since the epoch. */
  exp: number;
}

const TOKEN_PREFIX = "isr1";
export const DEFAULT_CREDENTIAL_TTL_SEC = 24 * 60 * 60;

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString("base64url");
}

function mac(key: string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data).digest();
}

/** Stable, non-reversible id for a set of platform keys. Empty keys count. */
export function credentialKeyId(...secrets: Array<string | undefined>): string {
  return crypto
    .createHash("sha256")
    .update(secrets.map((s) => s ?? "").join("\0"))
    .digest("hex")
    .slice(0, 16);
}

export function issueRelayToken(key: string, claims: RelayClaims): string {
  const payload = b64url(JSON.stringify(claims));
  return `${TOKEN_PREFIX}.${payload}.${b64url(mac(key, `${TOKEN_PREFIX}.${payload}`))}`;
}

export function isRelayToken(value: string): boolean {
  return value.startsWith(`${TOKEN_PREFIX}.`);
}

/** Claims of a token signed with `key` and not yet expired; null otherwise. */
export function verifyRelayToken(key: string, token: string, nowMs: number = Date.now()): RelayClaims | null {
  if (!key) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const expected = mac(key, `${parts[0]}.${parts[1]}`);
  let presented: Buffer;
  try {
    presented = Buffer.from(parts[2], "base64url");
  } catch {
    return null;
  }
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) return null;
  let claims: RelayClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as RelayClaims;
  } catch {
    return null;
  }
  if (typeof claims?.sid !== "string" || typeof claims.uid !== "string" || typeof claims.exp !== "number") return null;
  if (claims.exp * 1000 <= nowMs) return null;
  return claims;
}

/** The OpenCode password of one sandbox. */
export function sandboxPassword(secret: string, sandboxId: string): string {
  return `sbp_${b64url(mac(secret, `opencode-password\0${sandboxId}`)).slice(0, 40)}`;
}

/** When the credentials of a sandbox created at `createdAt` stop working, in ms. */
export function credentialsExpireAt(createdAt: string, ttlSec: number): number {
  return Date.parse(createdAt) + ttlSec * 1000;
}

export interface CredentialSecrets {
  relayKey?: string;
  opencodePassword?: string;
  ttlSec?: number;
  /**
   * Where the sandbox reaches the search proxy, e.g.
   * `http://172.17.16.17:8787/search/v1`.
   */
  searchBaseUrl?: string;
  /**
   * Put the sandbox's credential in that URL instead of leaving it to a header.
   *
   * Needed only for an image whose search client reads the header's value from
   * INNOSCALE_SEARCH_API_KEY, a name assertRuntimeEnvAllowed() refuses for
   * ending in _API_KEY -- there the request would otherwise arrive with no
   * credential at all. From the image that falls back to
   * INNOSCALE_RELAY_API_KEY this is off, and the token stops travelling in a
   * URL where a log can record it.
   */
  searchCredentialInUrl?: boolean;
}

/** Credentials for broker sandboxes, or undefined when neither key is configured. */
export function createSandboxCredentials(secrets: CredentialSecrets): SandboxCredentials | undefined {
  const relayKey = secrets.relayKey?.trim() || "";
  const opencodePassword = secrets.opencodePassword?.trim() || "";
  const searchBaseUrl = secrets.searchBaseUrl?.trim().replace(/\/+$/, "") || "";
  const searchCredentialInUrl = secrets.searchCredentialInUrl === true;
  if (!relayKey && !opencodePassword) return undefined;
  const ttlSec = secrets.ttlSec && secrets.ttlSec > 0 ? secrets.ttlSec : DEFAULT_CREDENTIAL_TTL_SEC;
  return {
    keyId: credentialKeyId(relayKey, opencodePassword),
    ttlSec,
    envFor(sandbox) {
      const out: Record<string, string> = {};
      if (relayKey) {
        const token = issueRelayToken(relayKey, {
          sid: sandbox.id,
          uid: sandbox.userId,
          exp: Math.floor(credentialsExpireAt(sandbox.createdAt, ttlSec) / 1000),
        });
        out.INNOSCALE_RELAY_KEY = token;
        out.INNOSCALE_RELAY_API_KEY = token;
        if (searchBaseUrl) {
          out.INNOSCALE_SEARCH_URL = searchCredentialInUrl
            ? `${searchBaseUrl}/SearchPro?k=${encodeURIComponent(token)}`
            : `${searchBaseUrl}/SearchPro`;
        }
      }
      if (opencodePassword) {
        const password = sandboxPassword(opencodePassword, sandbox.id);
        out.OPENCODE_PASSWORD = password;
        out.OPENCODE_SERVER_PASSWORD = password;
      }
      return out;
    },
  };
}
