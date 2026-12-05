import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  APP_MANIFEST_TIMEOUT_MS,
  appManifestUrl,
  createOpenCodeAppLoader,
  ensureStylesheet,
  iframeSource,
  loadOpenCodeApp,
} from "./load-opencode-app";
import { OpenCodeAppError } from "./manifest";
import type { OpenCodeAppModule } from "./types";

const BASE = "/opencode-app";

function moduleOf(pinId: string, mount: OpenCodeAppModule["mount"] = () => () => {}): OpenCodeAppModule {
  return { pinId, mount };
}

function manifestResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fetchReturning(...responses: Response[]): typeof fetch {
  const queue = [...responses];
  return vi.fn(() => Promise.resolve(queue.shift() ?? new Response(null, { status: 500 })));
}

beforeEach(() => {
  document.head.querySelectorAll("link[data-opencode-app-css]").forEach((link) => link.remove());
});

describe("appManifestUrl", () => {
  it("lives under the app base, one directory per pin", () => {
    expect(appManifestUrl(BASE, "v2.4.2")).toBe("/opencode-app/v2.4.2/manifest.json");
    expect(appManifestUrl(`${BASE}/`, "a/b")).toBe("/opencode-app/a%2Fb/manifest.json");
  });
});

describe("loadOpenCodeApp", () => {
  it("loads the manifest, injects its stylesheet once and returns the module", async () => {
    const fetchImpl = fetchReturning(manifestResponse({
      pinId: "v2.4.2",
      version: "v2.4.2",
      entry: { format: "module", url: "app.js" },
      css: ["app.css"],
    }));
    const loadModule = vi.fn().mockResolvedValue({ default: moduleOf("v2.4.2") });

    const loaded = await loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl, loadModule });

    expect(loaded).toMatchObject({ format: "module", pinId: "v2.4.2", version: "v2.4.2" });
    expect(fetchImpl).toHaveBeenCalledWith("/opencode-app/v2.4.2/manifest.json", expect.objectContaining({ credentials: "same-origin" }));
    expect(loadModule).toHaveBeenCalledWith("http://localhost:3000/opencode-app/v2.4.2/app.js");

    ensureStylesheet("http://localhost:3000/opencode-app/v2.4.2/app.css");
    expect(document.head.querySelectorAll('link[href="http://localhost:3000/opencode-app/v2.4.2/app.css"]')).toHaveLength(1);
  });

  it("returns a same-origin page for the iframe fallback", async () => {
    const fetchImpl = fetchReturning(manifestResponse({ pinId: "v2.4.2", entry: { format: "iframe", url: "index.html" } }));
    const loaded = await loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl });
    expect(loaded).toEqual({ format: "iframe", pinId: "v2.4.2", version: null, src: "http://localhost:3000/opencode-app/v2.4.2/index.html" });
  });

  it("reports a pin that has no build yet", async () => {
    await expect(loadOpenCodeApp({ pinId: "v9.9.9", appBaseUrl: BASE, fetchImpl: fetchReturning(new Response("Not Found", { status: 404 })) }))
      .rejects.toMatchObject({ name: "OpenCodeAppError", code: "not_found" });
  });

  it("gives up when the manifest never arrives, so the card can offer a retry", async () => {
    vi.useFakeTimers();
    try {
      // A request that only ends when its signal is aborted, like a connection that stalls.
      const fetchImpl = vi.fn((_path: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      }));

      const settled = loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(APP_MANIFEST_TIMEOUT_MS - 1);
      await vi.advanceTimersByTimeAsync(1);

      await expect(settled).resolves.toMatchObject({
        name: "OpenCodeAppError",
        code: "invalid",
        message: /could not be requested: did not arrive within 15 seconds/,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a module that reports another pin than its manifest", async () => {
    const fetchImpl = fetchReturning(manifestResponse({ pinId: "v2.4.2", entry: { format: "module", url: "app.js" } }));
    const loadModule = vi.fn().mockResolvedValue({ default: moduleOf("v2.3.0") });
    await expect(loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl, loadModule }))
      .rejects.toMatchObject({ code: "pin_mismatch" });
  });

  it("rejects a module without the mount contract", async () => {
    const fetchImpl = fetchReturning(manifestResponse({ pinId: "v2.4.2", entry: { format: "module", url: "app.js" } }));
    await expect(loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl, loadModule: async () => ({ hello: 1 }) }))
      .rejects.toMatchObject({ code: "load_failed", message: /does not export/ });
  });

  it("turns a failed module import into a load error", async () => {
    const fetchImpl = fetchReturning(manifestResponse({ pinId: "v2.4.2", entry: { format: "module", url: "app.js" } }));
    await expect(loadOpenCodeApp({
      pinId: "v2.4.2",
      appBaseUrl: BASE,
      fetchImpl,
      loadModule: async () => { throw new TypeError("Failed to fetch dynamically imported module"); },
    })).rejects.toMatchObject({ code: "load_failed" });
  });

  it("explains a broken manifest instead of throwing a raw error", async () => {
    await expect(loadOpenCodeApp({ pinId: "v2.4.2", appBaseUrl: BASE, fetchImpl: fetchReturning(new Response("<html>", { status: 200 })) }))
      .rejects.toMatchObject({ code: "invalid", message: /not JSON/ });
  });
});

describe("createOpenCodeAppLoader", () => {
  it("loads a pin once and reuses it", async () => {
    const fetchImpl = fetchReturning(manifestResponse({ pinId: "v2.4.2", entry: { format: "module", url: "app.js" } }));
    const loadModule = vi.fn().mockResolvedValue({ default: moduleOf("v2.4.2") });
    const loader = createOpenCodeAppLoader({ appBaseUrl: BASE, fetchImpl, loadModule });

    const [first, second] = await Promise.all([loader("v2.4.2"), loader("v2.4.2")]);
    expect(first).toBe(second);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await loader("v2.4.2");
    expect(loadModule).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed load, so retry fetches again", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockResolvedValueOnce(manifestResponse({ pinId: "v2.4.2", entry: { format: "module", url: "app.js" } }));
    const loadModule = vi.fn().mockResolvedValue({ default: moduleOf("v2.4.2") });
    const loader = createOpenCodeAppLoader({ appBaseUrl: BASE, fetchImpl, loadModule });

    await expect(loader("v2.4.2")).rejects.toBeInstanceOf(OpenCodeAppError);
    await expect(loader("v2.4.2")).resolves.toMatchObject({ pinId: "v2.4.2" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("iframeSource", () => {
  it("substitutes the session, product session, gateway, theme and language placeholders, URL-encoded", () => {
    const filled = iframeSource(
      "/opencode-app/p/index.html?session={sessionId}&productSession={productSessionId}&server={server}&theme={theme}&locale={locale}",
      {
        sessionId: "oc a/1",
        productSessionId: "ses 1",
        server: "http://localhost:3000/api/opencode",
        theme: "dark",
        locale: "zh",
      },
    );
    expect(filled).toBe(
      "/opencode-app/p/index.html?session=oc%20a%2F1&productSession=ses%201&server=http%3A%2F%2Flocalhost%3A3000%2Fapi%2Fopencode&theme=dark&locale=zh",
    );
  });

  it("leaves a page URL that has no product session placeholder as it is", () => {
    const older = "/opencode-app/p/index.html?session={sessionId}&server={server}&theme={theme}&locale={locale}";
    expect(iframeSource(older, { sessionId: "oc_1", productSessionId: "ses_1", server: "/api/opencode", theme: "dark", locale: "en" })).toBe(
      "/opencode-app/p/index.html?session=oc_1&server=%2Fapi%2Fopencode&theme=dark&locale=en",
    );
  });
});
