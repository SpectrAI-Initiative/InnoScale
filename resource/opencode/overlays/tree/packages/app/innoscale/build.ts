// InnoScale: what the library build knows at build time, kept apart from the App's own tree so that both the
// thin entry (mount.tsx) and the App (app.tsx) can read it without importing each other.
import pkg from "../package.json"

/** The version of this build, for the page to compare with the runtime's `/api/info`. */
export const version: string = import.meta.env.VITE_OPENCODE_VERSION ?? pkg.version
/** The OpenCode pin this build came from, the same one the runtime image reports. */
export const pinId: string = import.meta.env.VITE_INNOSCALE_PIN ?? ""

/**
 * Set by `mount()` before the App's modules load, and read there as the base path they were built with
 * (`import.meta.env.BASE_URL`, replaced with a read of this global in vite.innoscale.config.ts).
 */
export const BASE_GLOBAL = "__innoscaleOpenCodeBasePath"

/** The same normalization the App applies to a base path: a leading slash, no trailing slash, empty at the root. */
export function normalizeBasePath(base: string | undefined) {
  const trimmed = (base ?? "").replace(/^\/+|\/+$/, "")
  return trimmed ? `/${trimmed}` : ""
}

export type MountOptions = {
  /**
   * The Agent Gateway, as a path on the page's origin (`/api/opencode`). It is resolved against `location.origin`,
   * and the App then calls `<it>/api/<route>`. Defaults to the path the build was given.
   */
  serverUrl?: string
  /**
   * Where the App's own routes live in the page's URL, such as `/sandbox/42`: the App then navigates to
   * `/sandbox/42/new-session` and `/sandbox/42/server/<key>/session/<id>`, and the page must be served for
   * those paths too. With the default of `/`, the App owns the URL from the root. One App per page, since
   * this is read once.
   */
  basePath?: string
  /** Runs whenever the App applies a theme, so the page around it can follow. */
  onThemeApplied?: (mode: "light" | "dark", scheme: "system" | "light" | "dark") => void
}
