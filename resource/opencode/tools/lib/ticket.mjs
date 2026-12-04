import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";

/**
 * The Gateway's ticket, as the runtime's third and ninth patches verify it: a JWT signed with Ed25519 whose claims
 * name one sandbox, one OpenCode session and one user, and expire within seconds (requirement §6.4, item 2). The
 * control plane signs with the private key and the Broker gives the runtime only the public key, so this file
 * doubles as the reference the control plane can port: `createTicketIssuer()` is what its key service does once,
 * and `signTicket()` is what its Gateway does per request.
 */
export const TICKET_CLAIMS = ["sandboxId", "opencodeSessionId", "userId"];

/**
 * The furthest ahead a ticket may expire, as the runtime enforces it: it refuses a ticket that claims more,
 * as it refuses an expired one. A ticket is in the open between the Gateway and the sandbox for as long as it
 * is good, so a slip in the control plane's TTL must not make one a credential for the day.
 */
export const TICKET_MAX_TTL_SECONDS = 60 * 60;

const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A fresh Ed25519 key pair: `privateKey` is PEM, `publicKey` is the raw 32 bytes in base64url for the runtime. */
export function createTicketIssuer() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");
  return { privateKey: privateKey.export({ format: "pem", type: "pkcs8" }), publicKey: raw };
}

/**
 * Signs a ticket. `ttlSeconds` should be just longer than one proxied request; the default leaves room for a
 * streaming response to start, since the ticket is checked when the request arrives and not again afterwards.
 * More than `TICKET_MAX_TTL_SECONDS` is refused here, as the runtime refuses it: a slip in a caller's TTL must
 * not make a ticket a credential for the day. Nothing signs one on purpose but a test of that refusal, which
 * says so with `longer`.
 */
export function signTicket(privateKeyPem, claims, { ttlSeconds = 30, now = Date.now(), longer = false } = {}) {
  const missing = TICKET_CLAIMS.filter((claim) => typeof claims[claim] !== "string" || claims[claim].length === 0);
  if (missing.length > 0) throw new Error(`A ticket needs ${missing.join(", ")}`);
  if (!(Number.isFinite(ttlSeconds) && ttlSeconds > 0)) {
    throw new Error(`A ticket's ttlSeconds must be a positive number of seconds, not ${ttlSeconds}`);
  }
  if (!longer && ttlSeconds > TICKET_MAX_TTL_SECONDS) {
    throw new Error(
      `A ticket for ${ttlSeconds} s would outlive the ${TICKET_MAX_TTL_SECONDS} s the runtime takes, and be refused there: sign one for less, or say \`longer: true\` to test that refusal`,
    );
  }
  const iat = Math.floor(now / 1000);
  const header = encode({ alg: "EdDSA", typ: "JWT" });
  const payload = encode({ ...claims, iat, exp: iat + ttlSeconds });
  const signature = sign(null, Buffer.from(`${header}.${payload}`), createPrivateKey(privateKeyPem)).toString("base64url");
  return `${header}.${payload}.${signature}`;
}
