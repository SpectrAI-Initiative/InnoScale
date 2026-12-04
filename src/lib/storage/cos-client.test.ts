import { afterEach, describe, expect, it, vi } from "vitest";
import { CosHttpError, getObjectBytes, putObjectBytes } from "./cos-client";

const config = { secretId: "id", secretKey: "key", bucket: "b-123", region: "ap-shanghai", keyPrefix: "agent" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("binary COS objects", () => {
  it("uploads bytes with the given content type and a signed header", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200, headers: { etag: '"abc"' } }));
    vi.stubGlobal("fetch", fetchMock);
    const body = new Uint8Array([0, 1, 255]);

    await expect(putObjectBytes(config, "agent/u/w/runtime/s/state.tar.gz", body, "application/gzip")).resolves.toBe('"abc"');

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://b-123.cos.ap-shanghai.myqcloud.com/agent/u/w/runtime/s/state.tar.gz");
    expect(init.method).toBe("PUT");
    expect(Buffer.from(init.body as Uint8Array)).toEqual(Buffer.from(body));
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/gzip");
    expect(headers.Authorization).toMatch(/q-header-list=content-type;host/);
  });

  it("downloads bytes unchanged and returns null for a missing object", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([9, 0, 200]), { status: 200 })));
    await expect(getObjectBytes(config, "k")).resolves.toEqual(Buffer.from([9, 0, 200]));

    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
    await expect(getObjectBytes(config, "k")).resolves.toBeNull();
  });

  it("surfaces other HTTP errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("AccessDenied", { status: 403 })));
    await expect(getObjectBytes(config, "k")).rejects.toBeInstanceOf(CosHttpError);
  });
});
