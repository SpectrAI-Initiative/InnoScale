import { describe, expect, it, vi } from "vitest";
import { readSessionMessages } from "./message-reader";

describe("readSessionMessages", () => {
  it("fetches paginated messages without combining cursor with order and sends auth headers", async () => {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const s = String(url);
      urls.push(s);
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toMatch(/^Basic /);
      expect(headers["x-opencode-directory"]).toBe(encodeURIComponent("/research/ws1"));
      expect(headers["x-access-token"]).toBe("tok_1");

      if (!s.includes("cursor=")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "msg_1", type: "user", text: "hi" }],
            cursor: { next: "cur_2" },
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          data: [{ id: "msg_2", type: "assistant", content: [] }],
          cursor: {},
        }),
        { status: 200 },
      );
    });

    const result = await readSessionMessages({
      baseUrl: "http://127.0.0.1:4096/",
      opencodeSessionId: "oc_1",
      directory: "/research/ws1",
      password: "pw",
      extraHeaders: { "x-access-token": "tok_1" },
      pageLimit: 50,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(urls).toEqual([
      "http://127.0.0.1:4096/api/session/oc_1/message?limit=50&order=asc",
      "http://127.0.0.1:4096/api/session/oc_1/message?limit=50&cursor=cur_2",
    ]);
    expect(result.truncated).toBe(false);
    expect(result.messages.map((m) => m.id)).toEqual(["msg_1", "msg_2"]);
  });

  it("stops on repeated cursor or maxPages and marks truncated", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "msg_1", type: "user", text: "hi" }],
          cursor: { next: "loop_cur" },
        }),
        { status: 200 },
      ),
    );

    const result = await readSessionMessages({
      baseUrl: "http://127.0.0.1:4096",
      opencodeSessionId: "oc_1",
      directory: "/research/ws1",
      maxPages: 5,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.truncated).toBe(true);
    expect(result.messages).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws on non-2xx HTTP status or invalid payload", async () => {
    const failStatus = vi.fn(async () => new Response("err", { status: 502 }));
    await expect(
      readSessionMessages({
        baseUrl: "http://127.0.0.1:4096",
        opencodeSessionId: "oc_1",
        directory: "/research/ws1",
        fetchImpl: failStatus as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 502/);

    const badJson = vi.fn(async () => new Response(JSON.stringify({ wrong: true }), { status: 200 }));
    await expect(
      readSessionMessages({
        baseUrl: "http://127.0.0.1:4096",
        opencodeSessionId: "oc_1",
        directory: "/research/ws1",
        fetchImpl: badJson as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Invalid message list payload/);
  });
});
