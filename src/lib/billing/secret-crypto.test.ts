import { afterEach, describe, expect, it } from "vitest";
import { decryptBillingSecret, encryptBillingSecret } from "./secret-crypto";

describe("billing secret-crypto", () => {
  const original = process.env.AUTH_SECRET;

  afterEach(() => {
    if (original === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = original;
  });

  it("round-trips model-api-key and keeps legacy access-key purpose distinct", () => {
    process.env.AUTH_SECRET = "x".repeat(32);
    const userId = "user-1";
    const legacy = "isk_legacy-access-token-value";
    const model = "sk-test-tokenhub-secret-value";
    const legacyCipher = encryptBillingSecret(legacy, userId, "access-key");
    const modelCipher = encryptBillingSecret(model, userId, "model-api-key");
    expect(legacyCipher).not.toEqual(modelCipher);
    expect(decryptBillingSecret(legacyCipher, userId, "access-key")).toBe(legacy);
    expect(decryptBillingSecret(modelCipher, userId, "model-api-key")).toBe(model);
    expect(() => decryptBillingSecret(modelCipher, userId, "access-key")).toThrow();
  });

  it("binds ciphertext to userId via AAD", () => {
    process.env.AUTH_SECRET = "y".repeat(32);
    const cipher = encryptBillingSecret("sk-bound", "owner", "model-api-key");
    expect(() => decryptBillingSecret(cipher, "other", "model-api-key")).toThrow();
  });
});
