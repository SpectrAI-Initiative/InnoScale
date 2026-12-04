// InnoScale: the official App's own tree, loaded by mount.tsx. It is src/entry.tsx minus what belongs to a
// standalone page: the service worker, the PWA route persistence and the Sentry setup. The server is the Agent
// Gateway at `serverUrl`.
import "@/runtime/polyfills"
import "@/index.css"
import { render } from "solid-js/web"
import { AppBaseProviders, AppInterface } from "@/app"
import { PlatformProvider } from "@/runtime/platform/platform"
import { createWebPlatform } from "@/runtime/platform/web"
import { KeyboardInsets } from "@/runtime/platform/keyboard"
import { loadInitialLocale } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { pinId, version, type MountOptions } from "./build"

/** Renders the App into `target`; called by `mount()` in mount.tsx once the base path is known. */
export async function renderApp(target: HTMLElement, options: MountOptions, basePath: string) {
  const web = createWebPlatform(version)
  const url = new URL(options.serverUrl ?? web.currentServerUrl ?? "/api/opencode", location.origin).href.replace(/\/+$/, "")
  const server: ServerConnection.Http = { type: "http", http: { url } }
  const locale = await loadInitialLocale()
  const unmount = render(
    () => (
      <PlatformProvider value={web.platform}>
        <AppBaseProviders locale={locale} onThemeApplied={options.onThemeApplied}>
          <AppInterface canonicalLocalServer={ServerConnection.key(server)} servers={[server]}>
            <KeyboardInsets />
          </AppInterface>
        </AppBaseProviders>
      </PlatformProvider>
    ),
    target,
  )
  return {
    unmount: () => {
      unmount()
      delete target.dataset.opencodeMounted
    },
    serverUrl: url,
    version,
    pinId,
    basePath,
  }
}
