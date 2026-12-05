import { afterEach, describe, expect, it } from "vitest";
import { POST } from "./route";

const originalAuthMode = process.env.AUTH_MODE;

afterEach(() => {
  if (originalAuthMode === undefined) {
    delete process.env.AUTH_MODE;
  } else {
    process.env.AUTH_MODE = originalAuthMode;
  }
});

describe("POST /api/auth/register", () => {
  it("rejects registration when auth is disabled", async () => {
    process.env.AUTH_MODE = "disabled";
    const response = await POST();
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.error).toBe("Authentication is disabled");
  });

  it("rejects password registration permanently", async () => {
    delete process.env.AUTH_MODE;
    const response = await POST();
    const body = await response.json();
    expect(response.status).toBe(403);
    expect(body.error).toMatch(/identity provider/i);
  });
});
