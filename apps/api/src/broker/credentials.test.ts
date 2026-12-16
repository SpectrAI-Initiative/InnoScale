import { describe, expect, it } from "vitest";
import {
  createSandboxCredentials,
  credentialKeyId,
  issueRelayToken,
  sandboxPassword,
  verifyRelayToken,
} from "./credentials";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

describe("relay tokens", () => {
  it("round-trips the claims while unexpired and only under the signing key", () => {
    const token = issueRelayToken("k1", { sid: "sbx_a", uid: "u1", exp: NOW / 1000 + 60 });
    expect(verifyRelayToken("k1", token, NOW)).toEqual({ sid: "sbx_a", uid: "u1", exp: NOW / 1000 + 60 });
    expect(verifyRelayToken("k2", token, NOW)).toBeNull();
    expect(verifyRelayToken("k1", token, NOW + 60_000)).toBeNull();
    expect(verifyRelayToken("", token, NOW)).toBeNull();
  });

  it("rejects tampered claims and malformed tokens", () => {
    const token = issueRelayToken("k1", { sid: "sbx_a", uid: "u1", exp: NOW / 1000 + 60 });
    const [prefix, , sig] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ sid: "sbx_b", uid: "u1", exp: NOW / 1000 + 60 })).toString("base64url");
    expect(verifyRelayToken("k1", `${prefix}.${forged}.${sig}`, NOW)).toBeNull();
    for (const bad of ["", "k1", "isr1.x", "isr1.e30.", "isr0.e30.abc", `${token}.extra`]) {
      expect(verifyRelayToken("k1", bad, NOW)).toBeNull();
    }
  });
});

describe("sandbox credentials", () => {
  it("derives a distinct password per sandbox and a key id per key generation", () => {
    expect(sandboxPassword("p", "sbx_a")).not.toBe(sandboxPassword("p", "sbx_b"));
    expect(sandboxPassword("p", "sbx_a")).toBe(sandboxPassword("p", "sbx_a"));
    expect(sandboxPassword("p", "sbx_a")).not.toContain("p".repeat(2));
    expect(credentialKeyId("a", "b")).not.toBe(credentialKeyId("a", "c"));
    expect(credentialKeyId("a", "b")).toMatch(/^[0-9a-f]{16}$/);
  });

  it("puts only the sandbox's own token and password into its env", () => {
    const credentials = createSandboxCredentials({ relayKey: "relay-secret", opencodePassword: "pw-secret", ttlSec: 600 })!;
    const env = credentials.envFor({ id: "sbx_a", userId: "u1", createdAt: new Date(NOW).toISOString() });
    expect(Object.keys(env).sort()).toEqual(["INNOSCALE_RELAY_API_KEY", "INNOSCALE_RELAY_KEY", "OPENCODE_PASSWORD", "OPENCODE_SERVER_PASSWORD"]);
    expect(JSON.stringify(env)).not.toContain("relay-secret");
    expect(JSON.stringify(env)).not.toContain("pw-secret");
    expect(verifyRelayToken("relay-secret", env.INNOSCALE_RELAY_KEY, NOW)!.exp).toBe(NOW / 1000 + 600);
    expect(env.OPENCODE_PASSWORD).toBe(sandboxPassword("pw-secret", "sbx_a"));
  });

  it("isolates the same sandbox and user IDs under separate pre-release keys", () => {
    const sandbox = { id: "sbx_shared", userId: "u1", createdAt: new Date(NOW).toISOString() };
    const pre2 = createSandboxCredentials({ relayKey: "r2", opencodePassword: "p2" })!.envFor(sandbox);
    const pre3 = createSandboxCredentials({ relayKey: "r3", opencodePassword: "p3" })!.envFor(sandbox);
    expect(verifyRelayToken("r2", pre2.INNOSCALE_RELAY_KEY, NOW)?.sid).toBe(sandbox.id);
    expect(verifyRelayToken("r3", pre3.INNOSCALE_RELAY_KEY, NOW)?.sid).toBe(sandbox.id);
    expect(verifyRelayToken("r3", pre2.INNOSCALE_RELAY_KEY, NOW)).toBeNull();
    expect(verifyRelayToken("r2", pre3.INNOSCALE_RELAY_KEY, NOW)).toBeNull();
    expect(pre2.OPENCODE_SERVER_PASSWORD).not.toBe(pre3.OPENCODE_SERVER_PASSWORD);
  });

  it("is absent without keys and defaults to a one-day lifetime", () => {
    expect(createSandboxCredentials({})).toBeUndefined();
    expect(createSandboxCredentials({ relayKey: "k" })!.ttlSec).toBe(86400);
    expect(createSandboxCredentials({ relayKey: "k" })!.envFor({ id: "s", userId: "u", createdAt: new Date(NOW).toISOString() })).not.toHaveProperty("OPENCODE_PASSWORD");
  });
});
