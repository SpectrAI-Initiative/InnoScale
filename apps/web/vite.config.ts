import { fileURLToPath, URL } from "node:url";
import { defineConfig, loadEnv, type HtmlTagDescriptor, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { buildFontInitScript } from "./src/lib/font-constants";
import { innoscaleMockApi } from "./vite.mock";
import { parseMockAppFormat, parseMockScenario } from "./src/api/mock/scenarios";

// Same first-paint font preferences the Next root layout inlined before hydration.
const fontInitPlugin: Plugin = {
  name: "innoscale-font-init",
  transformIndexHtml(): HtmlTagDescriptor[] {
    return [{ tag: "script", children: buildFontInitScript(), injectTo: "head-prepend" }];
  },
};

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "");
  // The mock API is a development aid only; never let it ship in a production build.
  if (env.VITE_API_MOCK === "1" && mode === "production") {
    throw new Error("VITE_API_MOCK=1 must not be set for production builds of apps/web");
  }
  const mockApi = env.VITE_API_MOCK === "1"
    ? [innoscaleMockApi({ scenario: parseMockScenario(env.VITE_MOCK_RUNTIME_SCENARIO), appFormat: parseMockAppFormat(env.VITE_MOCK_APP_FORMAT) })]
    : [];
  return {
    plugins: [
      ...mockApi,
      react(),
      tailwindcss(),
      fontInitPlugin,
    ],
    resolve: {
      alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    },
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        // Control plane (apps/api, port 8787). WEB_API_PROXY_TARGET points this at
        // another origin while the control plane is not deployed yet.
        "/api": {
          target: env.WEB_API_PROXY_TARGET || "http://127.0.0.1:8787",
          changeOrigin: false,
        },
        // Keycloak is served same-origin under /auth by Nginx. Real sign-in only
        // completes behind the gateway; opt in with WEB_AUTH_PROXY_TARGET.
        ...(env.WEB_AUTH_PROXY_TARGET
          ? { "/auth": { target: env.WEB_AUTH_PROXY_TARGET, changeOrigin: true } }
          : {}),
      },
    },
    build: {
      outDir: "dist",
      sourcemap: false,
      rollupOptions: {
        output: {
          // Keep framework and text-rendering libraries in their own long-lived chunks.
          manualChunks(id) {
            if (!id.includes("node_modules")) return undefined;
            if (/[\\/]node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/.test(id)) {
              return "react-vendor";
            }
            if (
              /[\\/]node_modules[\\/](react-markdown|remark-[^\\/]*|rehype-[^\\/]*|unified|unist-[^\\/]*|mdast-[^\\/]*|hast-[^\\/]*|micromark[^\\/]*|katex|highlight\.js|lowlight|fault|vfile[^\\/]*|property-information|space-separated-tokens|comma-separated-tokens|web-namespaces|zwitch|bail|is-plain-obj|trough|decode-named-character-reference|character-entities[^\\/]*|trim-lines|html-void-elements|ccount|longest-streak|markdown-table|escape-string-regexp|devlop|html-url-attributes)[\\/]/.test(id)
            ) {
              return "markdown";
            }
            return undefined;
          },
        },
      },
    },
  };
});
