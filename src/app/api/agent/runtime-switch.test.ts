import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/default-skills", () => ({
  ensureProjectDefaultSkills: vi.fn(async () => undefined),
}));

import { POST } from "./route";

const original = process.env.AGENT_RUNTIME;

function request() {
  return new NextRequest("http://localhost/api/agent", {
    method: "POST",
    body: "{}",
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  delete process.env.AGENT_RUNTIME;
});

afterEach(() => {
  if (original === undefined) delete process.env.AGENT_RUNTIME;
  else process.env.AGENT_RUNTIME = original;
});

describe("POST /api/agent runtime switch", () => {
  it("refuses with a clear error when AGENT_RUNTIME=opencode", async () => {
    process.env.AGENT_RUNTIME = "opencode";

    const response = await POST(request());

    expect(response.status).toBe(501);
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining("AGENT_RUNTIME=opencode"),
    });
  });

  it("keeps running the legacy loop when the switch is unset", async () => {
    const response = await POST(request());

    // The legacy validation answered, so the loop was entered.
    expect(await response.text()).toBe("Missing workspaceId or cwd");
  });

  it("fails loudly for an unknown runtime instead of picking one", async () => {
    process.env.AGENT_RUNTIME = "opencode-latest";

    await expect(POST(request())).rejects.toThrow(/AGENT_RUNTIME/);
  });
});
