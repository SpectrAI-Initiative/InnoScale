import { fileURLToPath } from "node:url";
import path from "node:path";
import { defineConfig } from "vitest/config";

const here = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
  },
  resolve: {
    alias: {
      // Shares the InnoScale domain modules (db, auth, storage) with the Next app.
      "@": path.resolve(here, "../../src"),
      // One drizzle-orm instance for both apps/api and src/lib during tests.
      "drizzle-orm": path.resolve(here, "../../node_modules/drizzle-orm"),
      // The Next app's own copies of the stream packages: what the browser
      // really bundles. Tests parse bridge output with these to prove the two
      // SDK versions stay wire-compatible.
      "frontend-ai": path.resolve(here, "../../node_modules/ai"),
      "frontend-ai-provider-utils": path.resolve(here, "../../node_modules/@ai-sdk/provider-utils"),
    },
  },
});
