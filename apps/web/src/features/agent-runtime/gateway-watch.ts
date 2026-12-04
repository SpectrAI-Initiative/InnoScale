/**
 * Lets the shell notice what the official App's own traffic runs into, without
 * knowing anything about the App:
 *   - module format: `fetch` and `EventSource` of the page are wrapped for the
 *     lifetime of the mount. The watch is installed before `mount`, so the App
 *     sees the wrapped functions from its first request;
 *   - iframe format: the iframe's resource timing entries are read; current
 *     browsers record the response status on them, or 0 when a request got
 *     no answer. Two limits of that record, as Chromium keeps it: a request
 *     is written down only once its response body has been read, so a build
 *     that leaves bodies unread reports its failures but not its recovery,
 *     and a request the App cancels itself looks like a request that got no
 *     answer.
 *
 * The control plane stays the only authority. A signal never changes what the
 * Agent area shows by itself; it makes the shell re-check the runtime sooner
 * than the periodic check would.
 */
export type GatewaySignal =
  | { kind: "ok" }
  | { kind: "status"; status: number; code: string | null }
  | { kind: "network" };

function inputUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  // Read by shape: in the iframe format the objects come from another realm.
  const candidate = input as { url?: unknown; href?: unknown };
  return typeof candidate.url === "string" ? candidate.url : String(candidate.href ?? "");
}

/** True when `url` points into the Gateway (same origin, under its path). */
export function isGatewayUrl(url: string, gatewayUrl: string, base: string): boolean {
  let gateway: URL;
  let target: URL;
  try {
    gateway = new URL(gatewayUrl, base);
    target = new URL(url, base);
  } catch {
    return false;
  }
  if (target.origin !== gateway.origin) return false;
  const prefix = gateway.pathname.replace(/\/+$/, "");
  return target.pathname === prefix || target.pathname.startsWith(`${prefix}/`);
}

async function readCode(response: Response): Promise<string | null> {
  try {
    const body = (await response.clone().json()) as { code?: unknown };
    return typeof body.code === "string" ? body.code : null;
  } catch {
    return null;
  }
}

function isCancelled(error: unknown, signal: AbortSignal | undefined | null): boolean {
  return (signal?.aborted ?? false) || (error instanceof DOMException && error.name === "AbortError");
}

/** The abort signal of a request, whether it was given in `init` or travels with a `Request` object. */
function signalOf(input: RequestInfo | URL, init?: RequestInit): AbortSignal | undefined | null {
  if (init?.signal) return init.signal;
  // Read by shape: the object may come from another realm.
  const candidate = input as { signal?: unknown } | null;
  return candidate && typeof candidate === "object" && candidate.signal instanceof AbortSignal ? candidate.signal : undefined;
}

export interface GatewayWatchOptions {
  /** Same-origin Agent Gateway base. */
  gatewayUrl: string;
  /** The window the App makes its requests in. The page itself by default. */
  target?: Window;
  onSignal: (signal: GatewaySignal) => void;
}

/** Wraps `fetch` and `EventSource` of `target` for requests to the Gateway. Returns what restores them. */
export function installGatewayWatch(options: GatewayWatchOptions): () => void {
  const target = options.target ?? window;
  const belongs = (url: string) => isGatewayUrl(url, options.gatewayUrl, target.location.href);
  const originalFetch = target.fetch;
  // lib.dom does not list EventSource on Window; browsers have it there.
  const host = target as Window & { EventSource?: typeof EventSource };
  const OriginalEventSource = host.EventSource;

  const watchedFetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const watched = belongs(inputUrl(input));
    const signal = signalOf(input, init);
    try {
      const response = await originalFetch.call(target, input, init);
      if (watched) {
        if (response.status < 400) options.onSignal({ kind: "ok" });
        else options.onSignal({ kind: "status", status: response.status, code: await readCode(response) });
      }
      return response;
    } catch (error) {
      if (watched && !isCancelled(error, signal)) options.onSignal({ kind: "network" });
      throw error;
    }
  } as typeof fetch;

  target.fetch = watchedFetch;

  if (OriginalEventSource) {
    const Base = OriginalEventSource;
    class WatchedEventSource extends Base {
      constructor(url: string | URL, eventSourceInit?: EventSourceInit) {
        super(url, eventSourceInit);
        if (belongs(inputUrl(url))) {
          // An EventSource does not expose the status; a dropped stream is all the shell can see,
          // and it drops on every automatic reconnect too, so a stream that opens again is the answer that clears it.
          this.addEventListener("error", () => options.onSignal({ kind: "network" }));
          this.addEventListener("open", () => options.onSignal({ kind: "ok" }));
        }
      }
    }
    host.EventSource = WatchedEventSource;
  }

  return () => {
    target.fetch = originalFetch;
    if (OriginalEventSource) host.EventSource = OriginalEventSource;
  };
}

export interface GatewayResourceWatchOptions {
  gatewayUrl: string;
  /** The iframe's window. Same-origin, so its performance entries are readable. */
  target: Window;
  onSignal: (signal: GatewaySignal) => void;
  intervalMs?: number;
}

/**
 * Reads what the Gateway answered the App's requests from the resource timing
 * entries of `target`: a refusal, no answer at all, or an answer that says
 * the Gateway is back. Browsers that record no status report nothing, and
 * the periodic runtime check remains the only source.
 */
export function observeGatewayResources(options: GatewayResourceWatchOptions): () => void {
  // Entries are read once; they are forgotten together when the buffer is freed.
  let seen = new WeakSet<object>();
  const poll = () => {
    let entries: PerformanceEntryList;
    let performance: Performance;
    let base: string;
    try {
      performance = options.target.performance;
      entries = performance.getEntriesByType("resource");
      base = options.target.location.href;
    } catch {
      // Nothing to read: an older browser, or a page inside that navigated somewhere this document may not look.
      return;
    }
    for (const entry of entries) {
      if (seen.has(entry)) continue;
      seen.add(entry);
      if (!isGatewayUrl(entry.name, options.gatewayUrl, base)) continue;
      const status = (entry as PerformanceResourceTiming).responseStatus;
      // Current browsers record 0 for a request that got no answer; older ones have no property at all.
      if (typeof status !== "number") continue;
      if (status === 0) options.onSignal({ kind: "network" });
      else if (status >= 400) options.onSignal({ kind: "status", status, code: null });
      // An answered request is how the shell learns that the Gateway came back.
      else options.onSignal({ kind: "ok" });
    }
    // The browser keeps a few hundred entries per document; past that it would drop the new ones.
    if (entries.length >= 200) {
      try {
        performance.clearResourceTimings();
        seen = new WeakSet();
      } catch {
        // Nothing to free where the buffer cannot be cleared.
      }
    }
  };
  const timer = setInterval(poll, options.intervalMs ?? 2_000);
  return () => clearInterval(timer);
}
