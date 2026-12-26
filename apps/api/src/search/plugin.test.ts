import Fastify from "fastify";
import { describe, expect, it } from "vitest";

import { issueRelayToken } from "../broker/credentials";
import { redactSearchCredential, searchPlugin, type SearchOptions } from "./plugin";

const RELAY_KEY = "relay-shared-key";
// Deliberately not shaped like a real SecretId. A 36-character AKID string,
// however plainly invented, trips GitHub push protection: the push is refused
// for the whole branch, and for anyone who branches from it. TC3 signing uses
// the id only inside the Credential field, so its shape proves nothing here.
const SECRET_ID = "wsa-test-id-not-a-credential";
const SECRET_KEY = "secret000000000000000000000000ab";

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function build(overrides: Partial<SearchOptions> = {}) {
  const seen: Captured[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>),
      ),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
    });
    return new Response(JSON.stringify({ Response: { Pages: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const app = Fastify();
  const register = app.register(searchPlugin, {
    prefix: "/search/v1",
    relayKey: RELAY_KEY,
    upstreamBaseUrl: "https://wsa.tencentcloudapi.com",
    secretId: SECRET_ID,
    secretKey: SECRET_KEY,
    fetchImpl,
    ...overrides,
  });
  return { app, seen, ready: register };
}

async function post(
  app: ReturnType<typeof Fastify>,
  payload: unknown,
  opts: { auth?: string; url?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: opts.url ?? "/search/v1/SearchPro",
    headers: {
      "content-type": "application/json",
      ...(opts.auth ? { authorization: `Bearer ${opts.auth}` } : {}),
    },
    payload: payload as object,
  });
}

describe("search proxy auth", () => {
  it("refuses a request that carries no credential", async () => {
    const { app } = build();
    const res = await post(app, { Query: "crispr" });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it("accepts the shared relay key in a header", async () => {
    const { app, seen } = build();
    const res = await post(app, { Query: "crispr" }, { auth: RELAY_KEY });
    expect(res.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    await app.close();
  });

  it("ignores a URL credential unless the route was told to accept one", async () => {
    const { app, seen } = build();
    const res = await post(app, { Query: "crispr" }, {
      url: `/search/v1/SearchPro?k=${RELAY_KEY}`,
    });
    expect(res.statusCode).toBe(401);
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("accepts a URL credential when it was", async () => {
    const { app, seen } = build({ allowUrlCredential: true });
    const res = await post(app, { Query: "crispr" }, {
      url: `/search/v1/SearchPro?k=${RELAY_KEY}`,
    });
    expect(res.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    await app.close();
  });

  it("accepts a per-sandbox token the broker issued", async () => {
    const token = issueRelayToken(RELAY_KEY, {
      sid: "sbx-1",
      uid: "user-1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const { app, seen } = build({
      allowUrlCredential: true,
      verifyToken: async (presented) => presented === token,
    });
    const res = await post(app, { Query: "crispr" }, {
      url: `/search/v1/SearchPro?k=${encodeURIComponent(token)}`,
    });
    expect(res.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    await app.close();
  });

  it("answers 503 rather than calling upstream with no credential of its own", async () => {
    const { app, seen } = build({ secretId: "", secretKey: "" });
    const res = await post(app, { Query: "crispr" }, { auth: RELAY_KEY });
    expect(res.statusCode).toBe(503);
    expect(seen).toHaveLength(0);
    await app.close();
  });
});

describe("search proxy signing", () => {
  // A region header is what made the first live probe fail with
  // UnsupportedRegion: SearchPro is global, and the image's client sends none.
  it("signs without a region, and names the action and version the API expects", async () => {
    const { app, seen } = build();
    await post(app, { Query: "crispr" }, { auth: RELAY_KEY });
    const [call] = seen;
    expect(call.url).toBe("https://wsa.tencentcloudapi.com/");
    expect(call.headers["X-TC-Action"]).toBe("SearchPro");
    expect(call.headers["X-TC-Version"]).toBe("2025-05-08");
    expect(Object.keys(call.headers)).not.toContain("X-TC-Region");
    expect(call.headers.Authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=wsa-test-id-not-a-credential\/\d{4}-\d{2}-\d{2}\/wsa\/tc3_request, SignedHeaders=content-type;host, Signature=[0-9a-f]{64}$/,
    );
    await app.close();
  });

  it("never forwards the caller's own credential upstream", async () => {
    const { app, seen } = build();
    await post(app, { Query: "crispr" }, { auth: RELAY_KEY });
    expect(JSON.stringify(seen[0])).not.toContain(RELAY_KEY);
    await app.close();
  });
});

describe("search proxy request shape", () => {
  // Every call here is billed to us, so a sandbox picks the query and little else.
  it("requires a query", async () => {
    const { app, seen } = build();
    for (const payload of [{}, { Query: "" }, { Query: "   " }, { Query: 5 }, [], "x"]) {
      const res = await post(app, payload, { auth: RELAY_KEY });
      expect(res.statusCode).toBe(400);
    }
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("rejects a mode the API does not define", async () => {
    const { app, seen } = build();
    for (const Mode of [3, -1, "0", 1.5]) {
      const res = await post(app, { Query: "crispr", Mode }, { auth: RELAY_KEY });
      expect(res.statusCode).toBe(400);
    }
    expect(seen).toHaveLength(0);
    await app.close();
  });

  it("snaps the count to one the API accepts", async () => {
    const { app, seen } = build();
    for (const [asked, sent] of [[1, 10], [10, 10], [11, 20], [37, 40], [500, 50]]) {
      await post(app, { Query: "crispr", Cnt: asked }, { auth: RELAY_KEY });
      expect((seen.at(-1)!.body as { Cnt: number }).Cnt).toBe(sent);
    }
    await app.close();
  });

  it("defaults mode and count, and drops anything else the caller sent", async () => {
    const { app, seen } = build();
    await post(
      app,
      { Query: "crispr", Action: "DescribeInstances", Limit: 9999, Site: "nature.com" },
      { auth: RELAY_KEY },
    );
    expect(seen[0].body).toEqual({ Query: "crispr", Mode: 0, Cnt: 10, Site: "nature.com" });
    await app.close();
  });
});

describe("credential redaction", () => {
  // The token below is the shape the broker issues: isr1.<base64url>.<sig>.
  const TOKEN = "isr1.eyJzaWQiOiJzYnhfMSIsInVpZCI6InUxIiwiZXhwIjo5OTk5fQ.AbCdEf_-123";

  it("takes the credential out of the URL a log would record", () => {
    for (const url of [
      `/search/v1/SearchPro?k=${TOKEN}`,
      `/search/v1/SearchPro?a=1&k=${TOKEN}`,
      `/search/v1/SearchPro?k=${TOKEN}&a=1`,
      `/search/v1/SearchPro?K=${TOKEN}`,
    ]) {
      const out = redactSearchCredential(url);
      expect(out).not.toContain(TOKEN);
      expect(out).not.toContain("isr1.");
      expect(out).toMatch(/k=<redacted>/i);
    }
  });

  it("leaves a URL without a credential alone", () => {
    expect(redactSearchCredential("/search/v1/SearchPro")).toBe("/search/v1/SearchPro");
    expect(redactSearchCredential("/scp/v1/mcp/2/DrugSDA-Tool")).toBe("/scp/v1/mcp/2/DrugSDA-Tool");
    expect(redactSearchCredential("")).toBe("");
  });
});
