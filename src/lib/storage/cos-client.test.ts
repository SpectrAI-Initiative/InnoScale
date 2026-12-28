import { afterEach, describe, expect, it, vi } from "vitest";
import { CosHttpError, CosPreconditionError, getObject, getObjectBytes, putObject, putObjectBytes } from "./cos-client";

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

  it("retries once on transient network errors and 503 responses, without retrying 412 or 403", async () => {
    const netGetMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200, headers: { etag: '"e1"' } }));
    vi.stubGlobal("fetch", netGetMock);
    await expect(getObject(config, "k-get")).resolves.toEqual({ body: '{"ok":true}', etag: '"e1"' });
    expect(netGetMock).toHaveBeenCalledTimes(2);

    const netPutMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { etag: '"e2"' } }));
    vi.stubGlobal("fetch", netPutMock);
    await expect(putObject(config, "k-put", '{"a":1}')).resolves.toBe('"e2"');
    expect(netPutMock).toHaveBeenCalledTimes(2);

    const retry503Mock = vi
      .fn()
      .mockResolvedValueOnce(new Response("Service Unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 200, headers: { etag: '"e3"' } }));
    vi.stubGlobal("fetch", retry503Mock);
    await expect(putObject(config, "k-503", '{"b":2}')).resolves.toBe('"e3"');
    expect(retry503Mock).toHaveBeenCalledTimes(2);

    const noRetry412Mock = vi.fn(async () => new Response("Precondition Failed", { status: 412 }));
    vi.stubGlobal("fetch", noRetry412Mock);
    await expect(putObject(config, "k-412", "{}", { ifNoneMatch: "*" })).rejects.toBeInstanceOf(CosPreconditionError);
    expect(noRetry412Mock).toHaveBeenCalledTimes(1);

    const noRetry403Mock = vi.fn(async () => new Response("Forbidden", { status: 403 }));
    vi.stubGlobal("fetch", noRetry403Mock);
    await expect(getObjectBytes(config, "k-403")).rejects.toBeInstanceOf(CosHttpError);
    expect(noRetry403Mock).toHaveBeenCalledTimes(1);
  });
});
