/**
 * contract(uanu2002): messages between the shell and the App.
 *
 * A mounted module receives them as new props through `dispose.update`; a page
 * in the iframe receives them over `postMessage`. Either way the App follows
 * the shell's theme and language instead of its own settings, and tells the
 * shell which build loaded so the pin can be compared with the runtime's
 * (gate I3). The stand-in in apps/web/mock-app implements the other end.
 */
export type AppTheme = "light" | "dark";
export type AppLocale = "zh" | "en";

export const APP_SOURCE = "opencode-app";
export const SHELL_SOURCE = "innoscale-shell";

/** App → shell. */
export type AppToShellMessage =
  | { source: typeof APP_SOURCE; type: "hello"; pinId: string; version: string | null }
  | { source: typeof APP_SOURCE; type: "ready" };

/** shell → App (iframe format). */
export type ShellToAppMessage =
  | { source: typeof SHELL_SOURCE; type: "theme"; theme: AppTheme }
  | { source: typeof SHELL_SOURCE; type: "locale"; locale: AppLocale }
  | { source: typeof SHELL_SOURCE; type: "session"; sessionId: string; productSessionId: string };

/** Accepts a message that came from the App page; anything else is ignored. */
export function parseAppMessage(value: unknown): AppToShellMessage | null {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (record.source !== APP_SOURCE) return null;
  if (record.type === "hello" && typeof record.pinId === "string" && record.pinId) {
    return {
      source: APP_SOURCE,
      type: "hello",
      pinId: record.pinId,
      version: typeof record.version === "string" && record.version ? record.version : null,
    };
  }
  if (record.type === "ready") return { source: APP_SOURCE, type: "ready" };
  return null;
}

export function isSupportedLocale(value: unknown): value is AppLocale {
  return value === "zh" || value === "en";
}
