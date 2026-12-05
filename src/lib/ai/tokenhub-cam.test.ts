import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TOKENHUB_API_KEY_DEFAULT_QUOTA,
  TokenHubApiError,
  createTokenHubApiKey,
  describeTokenHubApiKeyCount,
  isTokenHubProvisioningConfigured,
  tokenHubCamConfig,
} from "./tokenhub-cam";

describe("tokenhub-cam config", () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
  });

  it("reports unconfigured when CAM secrets are missing", () => {
    delete process.env.TOKENHUB_SECRET_ID;
    delete process.env.TOKENHUB_SECRET_KEY;
    delete process.env.TENCENTCLOUD_SECRET_ID;
    delete process.env.TENCENTCLOUD_SECRET_KEY;
    expect(isTokenHubProvisioningConfigured()).toBe(false);
    expect(tokenHubCamConfig()).toBeNull();
  });

  it("defaults quota to 200 per main account per region", () => {
    process.env.TOKENHUB_SECRET_ID = "AKID-test";
    process.env.TOKENHUB_SECRET_KEY = "secret-test";
    delete process.env.TOKENHUB_API_KEY_QUOTA;
    const config = tokenHubCamConfig();
    expect(config?.quota).toBe(TOKENHUB_API_KEY_DEFAULT_QUOTA);
    expect(config?.region).toBe("ap-guangzhou");
  });

  it("rejects non-integer quota", () => {
    process.env.TOKENHUB_SECRET_ID = "AKID-test";
    process.env.TOKENHUB_SECRET_KEY = "secret-test";
    process.env.TOKENHUB_API_KEY_QUOTA = "many";
    expect(() => tokenHubCamConfig()).toThrow(/TOKENHUB_API_KEY_QUOTA/);
  });
});

describe("createTokenHubApiKey quota guard", () => {
  const original = { ...process.env };
  const fetchMock = vi.fn();

  afterEach(() => {
    process.env = { ...original };
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("refuses to create when DescribeApiKeyList reports quota exhausted", async () => {
    process.env.TOKENHUB_SECRET_ID = "AKID-test";
    process.env.TOKENHUB_SECRET_KEY = "secret-test";
    process.env.TOKENHUB_API_KEY_QUOTA = "2";
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ Response: { TotalCount: 2, RequestId: "r1" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(createTokenHubApiKey({ name: "innoscale-u1" })).rejects.toBeInstanceOf(TokenHubApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const action = (fetchMock.mock.calls[0][1] as RequestInit).headers;
    expect((action as Record<string, string>)["X-TC-Action"]).toBe("DescribeApiKeyList");
  });

  it("signs with TC3 credential scope date/service/tc3_request (no region segment)", async () => {
    process.env.TOKENHUB_SECRET_ID = "AKIDtestid";
    process.env.TOKENHUB_SECRET_KEY = "secret-test";
    process.env.TOKENHUB_REGION = "ap-guangzhou";
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ Response: { TotalCount: 3, RequestId: "r-scope" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(describeTokenHubApiKeyCount()).resolves.toBe(3);

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    const match = /Credential=([^,]+)/.exec(headers.Authorization);
    expect(match).toBeTruthy();
    // SecretId/YYYY-MM-DD/tokenhub/tc3_request — scope is exactly 3 segments (TC3, not AWS SigV4).
    const [, ...scopeParts] = match![1].split("/");
    expect(scopeParts).toEqual([
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      "tokenhub",
      "tc3_request",
    ]);
    expect(headers["X-TC-Region"]).toBe("ap-guangzhou");
  });
});
