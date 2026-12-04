// InnoScale: the official App as a library, for a front end that mounts it into a page of its own
// (requirement §6.3.1, "同页 DOM 挂载"). This entry is deliberately thin: the App itself is loaded by
// `mount()` (see app.tsx), because the App reads its router's base path while its modules load, and the base
// path is the page's choice, given to `mount()`.
import { BASE_GLOBAL, normalizeBasePath, type MountOptions } from "./build"

export { BASE_GLOBAL, normalizeBasePath, pinId, version, type MountOptions } from "./build"

export type Mounted = {
  /** Removes the App from the page. */
  unmount: () => void
  serverUrl: string
  version: string
  /** The OpenCode pin this build came from, the same one the runtime image reports. */
  pinId: string
  basePath: string
}

/**
 * Mounts the App into `target`. The page's own credential, a cookie or nothing at all, is the Gateway's
 * business; nothing here carries a server password.
 */
export async function mount(target: HTMLElement, options: MountOptions = {}): Promise<Mounted> {
  // Lazy chunks can import the entry chunk back under a distinct URL, so claim the target before async startup.
  if (target.dataset.opencodeMounted !== undefined) throw new Error("The OpenCode App is already mounted here")
  target.dataset.opencodeMounted = ""

  const basePath = normalizeBasePath(options.basePath)
  ;(globalThis as Record<string, unknown>)[BASE_GLOBAL] = basePath
  const app = await import("./app")
  return app.renderApp(target, options, basePath)
}
