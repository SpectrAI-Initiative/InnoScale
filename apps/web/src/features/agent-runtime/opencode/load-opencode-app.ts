import { asOpenCodeAppModule, type OpenCodeAppModule } from "./types";
import { OpenCodeAppError, parseOpenCodeAppManifest } from "./manifest";

/** What the loader hands to the slot: a mountable module, or a same-origin page for the iframe fallback. */
export type LoadedOpenCodeApp =
  | { format: "module"; pinId: string; version: string | null; app: OpenCodeAppModule }
  | { format: "iframe"; pinId: string; version: string | null; src: string };

export type OpenCodeAppLoader = (pinId: string) => Promise<LoadedOpenCodeApp>;

export type ModuleLoader = (url: string) => Promise<unknown>;

export interface LoadOpenCodeAppOptions {
  pinId: string;
  appBaseUrl: string;
  loadModule?: ModuleLoader;
  fetchImpl?: typeof fetch;
}

export function appManifestUrl(appBaseUrl: string, pinId: string): string {
  return `${appBaseUrl.replace(/\/+$/, "")}/${encodeURIComponent(pinId)}/manifest.json`;
}

function stylesheetId(href: string): string {
  return `opencode-app-css-${encodeURIComponent(href)}`;
}

/** App stylesheets are injected once per page, keyed by URL. */
export function ensureStylesheet(href: string): void {
  const id = stylesheetId(href);
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = href;
  link.dataset.opencodeAppCss = "";
  document.head.appendChild(link);
}

const defaultModuleLoader: ModuleLoader = (url) => import(/* @vite-ignore */ url);

/**
 * How long the manifest may take. Without a bound a stalled answer would keep
 * the "loading" panel up for as long as the browser waits, with no retry to click.
 */
export const APP_MANIFEST_TIMEOUT_MS = 15_000;

/**
 * Loads the official App build for one pin:
 * manifest → stylesheets → ES module exporting { pinId, mount }.
 * The pin is verified at both the manifest and the module (gate I3).
 */
export async function loadOpenCodeApp(options: LoadOpenCodeAppOptions): Promise<LoadedOpenCodeApp> {
  const manifestPath = appManifestUrl(options.appBaseUrl, options.pinId);
  // Entry URLs in the manifest are relative to the manifest, which needs an absolute base.
  const manifestUrl = new URL(manifestPath, document.baseURI).href;
  const fetchImpl = options.fetchImpl ?? fetch;
  // Ends the request when the answer does not come in time, which the card below can offer to retry.
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new DOMException("Timeout", "TimeoutError")), APP_MANIFEST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetchImpl(manifestPath, {
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: timeout.signal,
    });
  } catch (error) {
    // The browser reports the abort as a "TimeoutError"; say what happened in words.
    const reason =
      error instanceof DOMException && error.name === "TimeoutError"
        ? `did not arrive within ${Math.round(APP_MANIFEST_TIMEOUT_MS / 1000)} seconds`
        : error instanceof Error
          ? error.message
          : String(error);
    throw new OpenCodeAppError("invalid", `App manifest ${manifestUrl} could not be requested: ${reason}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    throw new OpenCodeAppError(
      response.status === 404 ? "not_found" : "invalid",
      `App manifest ${manifestUrl} returned ${response.status}`,
    );
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new OpenCodeAppError("invalid", `App manifest ${manifestUrl} is not JSON`);
  }
  const manifest = parseOpenCodeAppManifest(value, options.pinId, manifestUrl);
  if (manifest.entry.format === "iframe") {
    return { format: "iframe", pinId: manifest.pinId, version: manifest.version, src: manifest.entry.url };
  }
  for (const href of manifest.entry.css) ensureStylesheet(href);
  const source = manifest.entry.url;
  let loaded: unknown;
  try {
    loaded = await (options.loadModule ?? defaultModuleLoader)(source);
  } catch (error) {
    throw new OpenCodeAppError(
      "load_failed",
      `Loading the OpenCode App module ${source} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let app: OpenCodeAppModule;
  try {
    app = asOpenCodeAppModule(loaded, source);
  } catch (error) {
    throw new OpenCodeAppError("load_failed", error instanceof Error ? error.message : String(error));
  }
  if (app.pinId !== options.pinId) {
    throw new OpenCodeAppError(
      "pin_mismatch",
      `OpenCode App module ${source} reports pin ${app.pinId}, expected ${options.pinId}`,
      { appPin: app.pinId },
    );
  }
  return { format: "module", pinId: manifest.pinId, version: manifest.version, app };
}

/**
 * Memoizes builds per pin. Failed loads are not cached, so "retry" re-fetches.
 * Pinning happens per session (`runtimePin`), so several pins can be live at once
 * after an upgrade.
 */
export function createOpenCodeAppLoader(deps: {
  appBaseUrl: string;
  loadModule?: ModuleLoader;
  fetchImpl?: typeof fetch;
}): OpenCodeAppLoader {
  const cache = new Map<string, Promise<LoadedOpenCodeApp>>();
  return (pinId) => {
    let pending = cache.get(pinId);
    if (!pending) {
      pending = loadOpenCodeApp({ pinId, appBaseUrl: deps.appBaseUrl, loadModule: deps.loadModule, fetchImpl: deps.fetchImpl });
      pending.catch(() => cache.delete(pinId));
      cache.set(pinId, pending);
    }
    return pending;
  };
}

/** Values the shell fills into an iframe entry URL. */
export interface IframeEntryValues {
  /** opencodeSessionId from the control-plane session mapping. */
  sessionId: string;
  /** What the App sends as the Gateway's session request header. */
  productSessionId: string;
  /** Same-origin Agent Gateway base, absolute. */
  server: string;
  theme: string;
  locale: string;
}

const ENTRY_PLACEHOLDERS = ["sessionId", "productSessionId", "server", "theme", "locale"] as const;

/** `{sessionId}`, `{productSessionId}`, `{server}`, `{theme}` and `{locale}` in an iframe URL are replaced, URL-encoded. */
export function iframeSource(src: string, values: IframeEntryValues): string {
  return ENTRY_PLACEHOLDERS.reduce(
    (result, name) => result.replaceAll(`{${name}}`, encodeURIComponent(values[name])),
    src,
  );
}
