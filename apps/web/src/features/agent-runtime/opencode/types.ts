/**
 * contract(uanu2002): the official OpenCode App build for one pin.
 *
 * The frontend never imports `resource/opencode` directly. For every pin the
 * Runtime publishes a directory, served same-origin under
 * `${opencodeAppBaseUrl}/${pinId}/`, that contains:
 *
 *   manifest.json   describes the build (see manifest.ts)
 *   <entry module>  an ES module exporting the object below (module format)
 *   <page>          a same-origin page (iframe format) that reads
 *                  `session`, `productSession`, `server`, `theme` and `locale`
 *                  from its URL and keeps taking them from the shell over
 *                  postMessage (bridge.ts)
 *
 * The App is the upstream Solid `@opencode/app`. It owns streaming replies,
 * tool cards, diffs, permission prompts and interruption; nothing here re-implements
 * them. Its `ServerConnection` points at the Agent Gateway only, so the browser
 * never learns a sandbox address or the OpenCode server password (gate E1).
 */
import type { AppLocale, AppTheme } from "./bridge";
import type { OpenCodeServerConnection } from "./server-connection";

export interface OpenCodeAppProps {
  /** Agent Gateway for this session, as an absolute same-origin URL. */
  server: OpenCodeServerConnection;
  /** opencodeSessionId from the control-plane session mapping. */
  sessionId: string;
  /**
   * productSessionId: what the App sends as the `x-innoscale-session` request
   * header on every request to the Gateway (server-connection.ts). The Gateway
   * finds the session's directory and rules by it, not by `sessionId`.
   */
  productSessionId: string;
  /** The shell's light/dark setting. The App must not keep a theme of its own. */
  theme: AppTheme;
  /** The shell's language. */
  locale: AppLocale;
}

/** Unmounts the App. A mounted App should also take changed props without remounting. */
export type OpenCodeAppDispose = (() => void) & {
  update?(props: OpenCodeAppProps): void;
};

export interface OpenCodeAppModule {
  /** Pin this build belongs to. Must equal AgentRuntimeInfo.runtimePin (gate I3). */
  pinId: string;
  /**
   * Mounts the App inside `slot` (the `#opencode-slot` element) and returns the
   * function that unmounts it. Synchronous; the Gateway is reached by the App.
   */
  mount(slot: HTMLElement, props: OpenCodeAppProps): OpenCodeAppDispose;
}

/** Accepts a module whose default export, or namespace, is an OpenCodeAppModule. */
export function asOpenCodeAppModule(candidate: unknown, source: string): OpenCodeAppModule {
  const record = (typeof candidate === "object" && candidate !== null ? candidate : {}) as Record<string, unknown>;
  const inner = (typeof record.default === "object" && record.default !== null ? record.default : record) as Record<string, unknown>;
  if (typeof inner.pinId !== "string" || !inner.pinId || typeof inner.mount !== "function") {
    throw new Error(`OpenCode App module from ${source} does not export { pinId, mount }`);
  }
  return { pinId: inner.pinId, mount: inner.mount as OpenCodeAppModule["mount"] };
}
