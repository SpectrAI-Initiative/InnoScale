/**
 * Messages exchanged between the shell (React) and the App page (iframe), and
 * the `update` calls a mounted module receives. The shell keeps an identical
 * copy in src/features/agent-runtime/opencode/bridge.ts; the two must stay in
 * sync. This is the reference implementation of contract(uanu2002)'s bridge.
 */
export const APP_SOURCE = "opencode-app";
export const SHELL_SOURCE = "innoscale-shell";

export type Theme = "light" | "dark" | "system";
export type Locale = "zh" | "en";

export type PermissionResponse = "once" | "always" | "reject";

/** App → shell. */
export type AppToShellMessage =
  | { source: typeof APP_SOURCE; type: "hello"; pinId: string; version: string | null }
  | { source: typeof APP_SOURCE; type: "ready" };

/** shell → App. */
export type ShellToAppMessage =
  | { source: typeof SHELL_SOURCE; type: "theme"; theme: Theme }
  | { source: typeof SHELL_SOURCE; type: "locale"; locale: Locale }
  | { source: typeof SHELL_SOURCE; type: "session"; sessionId: string; productSessionId?: string };

export function parseShellMessage(value: unknown): ShellToAppMessage | null {
  const record = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  if (record.source !== SHELL_SOURCE) return null;
  if (record.type === "theme" && (record.theme === "light" || record.theme === "dark" || record.theme === "system")) {
    return { source: SHELL_SOURCE, type: "theme", theme: record.theme };
  }
  if (record.type === "locale" && (record.locale === "zh" || record.locale === "en")) {
    return { source: SHELL_SOURCE, type: "locale", locale: record.locale };
  }
  if (record.type === "session" && typeof record.sessionId === "string" && record.sessionId) {
    return {
      source: SHELL_SOURCE,
      type: "session",
      sessionId: record.sessionId,
      productSessionId: typeof record.productSessionId === "string" ? record.productSessionId : undefined,
    };
  }
  return null;
}
