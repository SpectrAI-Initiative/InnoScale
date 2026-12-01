import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  forwardToAgentBridge: vi.fn(),
}));

vi.mock("@/lib/agent/agent-bridge-handoff", () => ({
  forwardToAgentBridge: mocks.forwardToAgentBridge,
}));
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
  mocks.forwardToAgentBridge.mockReset();
});

afterEach(() => {
  if (original === undefined) delete process.env.AGENT_RUNTIME;
  else process.env.AGENT_RUNTIME = original;
});

describe("POST /api/agent runtime switch", () => {
  it("hands the request over untouched when AGENT_RUNTIME=opencode", async () => {
    process.env.AGENT_RUNTIME = "opencode";
    const bridged = new Response("bridged", { status: 200 });
    mocks.forwardToAgentBridge.mockResolvedValue(bridged);
    const req = request();

    const response = await POST(req);

    expect(response).toBe(bridged);
    expect(mocks.forwardToAgentBridge).toHaveBeenCalledTimes(1);
    expect(mocks.forwardToAgentBridge.mock.calls[0]?.[0]).toBe(req);
  });

  it("keeps running the legacy loop when the switch is unset", async () => {
    const response = await POST(request());

    expect(mocks.forwardToAgentBridge).not.toHaveBeenCalled();
    // The legacy validation answered, not the bridge.
    expect(await response.text()).toBe("Missing workspaceId or cwd");
  });

  it("fails loudly for an unknown runtime instead of picking one", async () => {
    process.env.AGENT_RUNTIME = "opencode-latest";

    await expect(POST(request())).rejects.toThrow(/AGENT_RUNTIME/);
    expect(mocks.forwardToAgentBridge).not.toHaveBeenCalled();
  });
});
