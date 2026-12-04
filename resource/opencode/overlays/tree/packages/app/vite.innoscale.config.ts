import { defineConfig } from "vite"
import app from "./vite.config"

// InnoScale: builds innoscale/mount.tsx, the official App as a library for a page that mounts it itself
// (requirement §6.3.1), into dist/embed beside the standalone App in dist. The plugins are the App's own, so the
// result is the same App; only the entry and the output format differ. The service worker and the PWA icons belong
// to the standalone page and are left out. Build it with the same environment as the standalone App, plus
// VITE_INNOSCALE_PIN. A library loads its own chunks relative to itself, so it works wherever the front end serves
// dist/embed, as long as `_assets/` and `assets/` stay next to `opencode-app.js`.
export default defineConfig(({ mode }) => ({
  ...app,
  // Two replacements a library build needs and an application build gets from Vite:
  // - Vite replaces process.env.NODE_ENV in an application build but not in a library build, and a dependency
  //   such as TanStack Query reads it at runtime, where a browser has no `process`.
  // - The App serves its routes under the base path it was built with (`import.meta.env.BASE_URL`). Mounted in a
  //   page, that is the page's choice instead: `mount(el, { basePath })` sets innoscale/build.ts's global before
  //   the App's modules load, and this is where they read it.
  define: {
    ...app.define,
    "process.env.NODE_ENV": JSON.stringify(mode === "development" ? "development" : "production"),
    "import.meta.env.BASE_URL": 'globalThis.__innoscaleOpenCodeBasePath ?? "/"',
  },
  plugins: (app.plugins ?? []).flat(Infinity).filter((plugin) => plugin && !/pwa|icons/.test(plugin.name)),
  build: {
    ...app.build,
    outDir: "dist/embed",
    // dist holds the standalone App; only dist/embed is this build's.
    emptyOutDir: false,
    sourcemap: false,
    // A library brings its own stylesheet in separately, under a name the page can know.
    lib: { entry: "innoscale/mount.tsx", formats: ["es"] },
    rolldownOptions: {
      output: {
        entryFileNames: "opencode-app.js",
        chunkFileNames: "_assets/[name]-[hash].js",
        assetFileNames: (asset) =>
          (asset.names ?? []).some((name) => name.endsWith(".css"))
            ? "opencode-app.css"
            : "_assets/[name]-[hash][extname]",
      },
    },
  },
}))
