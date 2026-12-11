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

  it("percent-encodes Unicode in the request URL but signs the raw Pathname", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200, headers: { etag: '"u"' } }));
    vi.stubGlobal("fetch", fetchMock);
    const key = "sandbox/workspaces/users/u1/默认空间/.keep";

    await putObjectBytes(config, key, new Uint8Array(), "application/octet-stream");

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://b-123.cos.ap-shanghai.myqcloud.com/sandbox/workspaces/users/u1/%E9%BB%98%E8%AE%A4%E7%A9%BA%E9%97%B4/.keep",
    );
    const headers = init.headers as Record<string, string>;
    const auth = headers.Authorization;
    const keyTime = /q-sign-time=([^&]+)/.exec(auth)?.[1];
    expect(keyTime).toBeTruthy();
    const { createHmac, createHash } = await import("node:crypto");
    const signKey = createHmac("sha1", config.secretKey).update(keyTime!).digest("hex");
    const quote = (value: string) =>
      encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
    const httpHeaders = `content-type=${quote("application/octet-stream")}&host=${quote(`${config.bucket}.cos.${config.region}.myqcloud.com`)}`;
    const rawPath = `/${key}`;
    const encPath = `/${key.split("/").map(encodeURIComponent).join("/")}`;
    const sigFor = (pathname: string) => {
      const httpString = `put\n${pathname}\n\n${httpHeaders}\n`;
      const stringToSign = `sha1\n${keyTime}\n${createHash("sha1").update(httpString).digest("hex")}\n`;
      return createHmac("sha1", signKey).update(stringToSign).digest("hex");
    };
    const got = /q-signature=([^&]+)/.exec(auth)?.[1];
    expect(got).toBe(sigFor(rawPath));
    expect(got).not.toBe(sigFor(encPath));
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
