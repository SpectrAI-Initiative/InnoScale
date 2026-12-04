import { afterEach, describe, expect, it, vi } from "vitest";
import { installGatewayWatch, isGatewayUrl, observeGatewayResources } from "./gateway-watch";

const BASE = "http://localhost/workspace/ws-1";
const GATEWAY = "/api/opencode";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const respond = (status: number, body: unknown = {}) =>
  vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })));

describe("isGatewayUrl", () => {
  it("accepts same-origin URLs under the gateway path, and nothing else", () => {
    expect(isGatewayUrl("/api/opencode/global/health", GATEWAY, BASE)).toBe(true);
    expect(isGatewayUrl("http://localhost/api/opencode", GATEWAY, BASE)).toBe(true);
    expect(isGatewayUrl("/api/opencode", GATEWAY, BASE)).toBe(true);
    expect(isGatewayUrl("/api/opencode-evil/x", GATEWAY, BASE)).toBe(false);
    expect(isGatewayUrl("/api/settings", GATEWAY, BASE)).toBe(false);
    expect(isGatewayUrl("https://elsewhere.test/api/opencode/x", GATEWAY, BASE)).toBe(false);
    expect(isGatewayUrl("http://localhost:5173/api/opencode/x", "http://localhost:8787/api/opencode", BASE)).toBe(false);
  });

  it("is false for URLs that do not parse", () => {
    expect(isGatewayUrl("/api/opencode/x", GATEWAY, "\u0000")).toBe(false);
  });
});

describe("installGatewayWatch", () => {
  it("reports what the Gateway answers the App's requests", async () => {
    const onSignal = vi.fn();
    const fetchImpl = respond(402, { code: "billing_rejected" });
    vi.stubGlobal("fetch", fetchImpl);
    installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });

    await fetch(`${GATEWAY}/global/health`);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "status", status: 402, code: "billing_rejected" });

    fetchImpl.mockImplementationOnce(() => Promise.resolve(new Response("{}", { status: 200 })));
    await fetch(`${GATEWAY}/session/oc_ses-1/message`);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "ok" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("takes Request objects and URLs like plain strings do", async () => {
    const onSignal = vi.fn();
    vi.stubGlobal("fetch", respond(503));
    installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });

    // Absolute URLs are judged against the page's own origin, like relative ones.
    await fetch(new Request(`${window.location.origin}${GATEWAY}/global/health`));
    await fetch(new URL(`${GATEWAY}/global/event`, window.location.href));
    expect(onSignal).toHaveBeenCalledTimes(2);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "status", status: 503, code: null });
  });

  it("ignores requests that are not the Gateway's", async () => {
    const onSignal = vi.fn();
    vi.stubGlobal("fetch", respond(500));
    installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });

    await fetch("/api/settings");
    await fetch("/opencode-app/v2.4.2/manifest.json");
    expect(onSignal).not.toHaveBeenCalled();
  });

  it("reports a request that got no answer, but not one the caller cancelled", async () => {
    const onSignal = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn((_input: unknown, init?: RequestInit) =>
        init?.signal?.aborted
          ? Promise.reject(new DOMException("Aborted", "AbortError"))
          : Promise.reject(new TypeError("Failed to fetch")),
      ),
    );
    installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });

    await fetch(`${GATEWAY}/global/event`).catch(() => undefined);
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "network" });

    const controller = new AbortController();
    controller.abort();
    await fetch(`${GATEWAY}/global/event`, { signal: controller.signal }).catch(() => undefined);
    expect(onSignal).toHaveBeenCalledTimes(1);
  });

  it("does not count a request the App cancelled through its Request object either", async () => {
    const onSignal = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: Request) => (input.signal?.aborted ? Promise.reject(input.signal.reason) : Promise.resolve(new Response("{}")))),
    );
    installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });

    // A client that gives up waiting usually aborts with its own reason, not "AbortError".
    const controller = new AbortController();
    const request = new Request(`${window.location.origin}${GATEWAY}/global/health`, { signal: controller.signal });
    controller.abort(new DOMException("The user gave up waiting", "TimeoutError"));
    await fetch(request).catch(() => undefined);

    expect(onSignal).not.toHaveBeenCalled();
  });

  it("restores fetch when it stops", async () => {
    const plain = respond(200);
    vi.stubGlobal("fetch", plain);
    const stop = installGatewayWatch({ gatewayUrl: GATEWAY, onSignal: vi.fn() });
    expect(window.fetch).not.toBe(plain);

    stop();
    expect(window.fetch).toBe(plain);
  });

  it("reports a dropped event stream", () => {
    class FakeEventSource {
      readonly listeners = new Map<string, () => void>();
      constructor(public readonly url: string) {}
      addEventListener(type: string, listener: () => void) {
        this.listeners.set(type, listener);
      }
      drop() {
        this.listeners.get("error")?.();
      }
      reopen() {
        this.listeners.get("open")?.();
      }
    }
    const created: FakeEventSource[] = [];
    vi.stubGlobal(
      "EventSource",
      class extends FakeEventSource {
        constructor(url: string) {
          super(url);
          created.push(this);
        }
      },
    );
    const stubbed = window.EventSource;
    const onSignal = vi.fn();
    const stop = installGatewayWatch({ gatewayUrl: GATEWAY, onSignal });
    expect(window.EventSource).not.toBe(stubbed);

    const stream = new EventSource(`${GATEWAY}/global/event`);
    (created[0] as unknown as { drop(): void }).drop();
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "network" });
    // The browser reconnects by itself; a stream that is open again is an answered request.
    (created[0] as unknown as { reopen(): void }).reopen();
    expect(onSignal).toHaveBeenCalledTimes(2);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "ok" });
    expect(stream).toBeInstanceOf(FakeEventSource);

    stop();
    expect(window.EventSource).toBe(stubbed);
  });
});

describe("observeGatewayResources", () => {
  function windowWith(entries: unknown[]) {
    return {
      location: { href: BASE },
      performance: { getEntriesByType: () => entries },
    } as unknown as Window;
  }

  it("reads the status the Gateway gave to new entries, once each", () => {
    vi.useFakeTimers();
    const refused = { name: `http://localhost${GATEWAY}/session/oc_ses-1/message`, responseStatus: 503 };
    const fine = { name: `http://localhost${GATEWAY}/global/health`, responseStatus: 200 };
    const elsewhere = { name: "http://localhost/api/settings", responseStatus: 500 };
    const target = windowWith([refused, fine, elsewhere]);
    const onSignal = vi.fn();

    const stop = observeGatewayResources({ gatewayUrl: GATEWAY, target, onSignal });
    vi.advanceTimersByTime(2_000);
    // The request outside the Gateway says nothing; an answered one says the Gateway is there.
    expect(onSignal.mock.calls.map(([signal]) => signal)).toEqual([
      { kind: "status", status: 503, code: null },
      { kind: "ok" },
    ]);
    vi.advanceTimersByTime(2_000);
    expect(onSignal).toHaveBeenCalledTimes(2);

    const later = { name: `http://localhost${GATEWAY}/global/event`, responseStatus: 401 };
    entriesPush(target, later);
    vi.advanceTimersByTime(2_000);
    expect(onSignal).toHaveBeenLastCalledWith({ kind: "status", status: 401, code: null });

    stop();
    vi.advanceTimersByTime(10_000);
    expect(onSignal).toHaveBeenCalledTimes(3);
  });

  it("says nothing where the browser records no status", () => {
    vi.useFakeTimers();
    const target = windowWith([{ name: `http://localhost${GATEWAY}/x` }]);
    const onSignal = vi.fn();
    observeGatewayResources({ gatewayUrl: GATEWAY, target, onSignal });
    vi.advanceTimersByTime(2_000);
    expect(onSignal).not.toHaveBeenCalled();
  });

  it("keeps quiet once the page inside cannot be read any more", () => {
    vi.useFakeTimers();
    // A page that navigated to another origin: the browser throws on every look at it.
    const target = {
      location: { href: BASE },
      get performance(): Performance {
        throw new DOMException("Blocked", "SecurityError");
      },
    } as unknown as Window;
    const onSignal = vi.fn();

    observeGatewayResources({ gatewayUrl: GATEWAY, target, onSignal });
    expect(() => vi.advanceTimersByTime(10_000)).not.toThrow();
    expect(onSignal).not.toHaveBeenCalled();
  });

  it("reports a request that got no answer as a network failure, once per request", () => {
    vi.useFakeTimers();
    const target = windowWith([{ name: `http://localhost${GATEWAY}/global/health`, responseStatus: 0 }]);
    const onSignal = vi.fn();
    observeGatewayResources({ gatewayUrl: GATEWAY, target, onSignal });
    vi.advanceTimersByTime(2_000);
    vi.advanceTimersByTime(2_000);
    expect(onSignal).toHaveBeenCalledTimes(1);
    expect(onSignal).toHaveBeenCalledWith({ kind: "network" });
  });

  it("frees the browser's buffer once it fills up, and keeps reading what comes after", () => {
    vi.useFakeTimers();
    let cleared = false;
    const entries: unknown[] = [];
    const target = {
      location: { href: BASE },
      performance: {
        getEntriesByType: () => entries,
        clearResourceTimings: () => {
          cleared = true;
        },
      },
    } as unknown as Window;
    const onSignal = vi.fn();
    observeGatewayResources({ gatewayUrl: GATEWAY, target, onSignal });
    const refused = { name: `http://localhost${GATEWAY}/x`, responseStatus: 503 };
    entriesPush(target, refused);
    vi.advanceTimersByTime(2_000);
    expect(onSignal).toHaveBeenCalledTimes(1);

    // Two hundred more requests fill the buffer; it is freed and starts over.
    for (let i = 0; i < 200; i++) entriesPush(target, { name: `http://localhost/asset-${i}`, responseStatus: 200 });
    vi.advanceTimersByTime(2_000);
    expect(cleared).toBe(true);
    entriesPush(target, refused);
    vi.advanceTimersByTime(2_000);
    expect(onSignal).toHaveBeenCalledTimes(2);
  });
});

function entriesPush(target: Window, entry: unknown): void {
  // The fake window keeps returning the same array, so growing it is all it takes.
  (target as unknown as { performance: { getEntriesByType: () => unknown[] } }).performance.getEntriesByType().push(entry);
}
