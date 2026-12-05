/**
 * contract(uanu2002): shape of `${opencodeAppBaseUrl}/${pinId}/manifest.json`.
 *
 *   {
 *     "pinId": "v2.4.2",                  // must match the directory and the runtime pin
 *     "version": "v2.4.2",                // display only
 *     "entry": { "format": "module", "url": "app.js" },
 *     "css": ["app.css"]                  // optional, module format only; injected before mount
 *   }
 *   // or, as a same-origin page in an iframe:
 *   {
 *     "pinId": "v2.4.2",
 *     "version": "v2.4.2",
 *     "entry": {
 *       "format": "iframe",
 *       "url": "index.html?session={sessionId}&server={server}&theme={theme}&locale={locale}"
 *     }
 *   }
 *
 * URLs are relative to the manifest or same-origin absolute paths. The same-page
 * Solid mount is the default; the iframe form is the fallback named in the
 * design doc and must still be same-origin (never the sandbox). The page form
 * reads the four placeholders from its URL and keeps receiving theme, locale
 * and session changes over postMessage (`bridge.ts`).
 */
export interface OpenCodeAppManifest {
  pinId: string;
  version: string | null;
  entry:
    | { format: "module"; url: string; css: string[] }
    | { format: "iframe"; url: string };
}

export type OpenCodeAppErrorCode = "not_found" | "pin_mismatch" | "cross_origin" | "invalid" | "load_failed";

/** Every failure of the App loader, with a code the UI has copy for. */
export class OpenCodeAppError extends Error {
  readonly code: OpenCodeAppErrorCode;
  /** For a pin mismatch: the pin the App build said it is. */
  readonly appPin: string | null;

  constructor(code: OpenCodeAppErrorCode, message: string, options: { appPin?: string } = {}) {
    super(message);
    this.name = "OpenCodeAppError";
    this.code = code;
    this.appPin = options.appPin ?? null;
  }
}

function resolveUrl(value: unknown, manifestUrl: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new OpenCodeAppError("invalid", `App manifest: ${label} is missing`);
  }
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(manifestUrl);
    resolved = new URL(value, base);
  } catch {
    throw new OpenCodeAppError("invalid", `App manifest: ${label} is not a URL relative to ${manifestUrl}`);
  }
  if (resolved.origin !== base.origin) {
    throw new OpenCodeAppError("cross_origin", `App manifest: ${label} must be same-origin (${resolved.href})`);
  }
  return resolved.href;
}

export function parseOpenCodeAppManifest(value: unknown, expectedPinId: string, manifestUrl: string): OpenCodeAppManifest {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (typeof record.pinId !== "string" || !record.pinId) {
    throw new OpenCodeAppError("invalid", `App manifest at ${manifestUrl} has no pinId`);
  }
  if (record.pinId !== expectedPinId) {
    throw new OpenCodeAppError(
      "pin_mismatch",
      `App manifest at ${manifestUrl} declares pin ${record.pinId}, expected ${expectedPinId}`,
    );
  }
  const entry = (typeof record.entry === "object" && record.entry !== null ? record.entry : {}) as Record<string, unknown>;
  const version = typeof record.version === "string" && record.version ? record.version : null;
  if (entry.format === "iframe") {
    return { pinId: record.pinId, version, entry: { format: "iframe", url: resolveUrl(entry.url, manifestUrl, "entry.url") } };
  }
  if (entry.format !== "module") {
    throw new OpenCodeAppError("invalid", `App manifest at ${manifestUrl}: entry.format must be "module" or "iframe"`);
  }
  const css = Array.isArray(record.css)
    ? record.css.map((href, index) => resolveUrl(href, manifestUrl, `css[${index}]`))
    : [];
  return {
    pinId: record.pinId,
    version,
    entry: { format: "module", url: resolveUrl(entry.url, manifestUrl, "entry.url"), css },
  };
}
