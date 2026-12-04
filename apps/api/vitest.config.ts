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
      // One mysql2 instance to go with it.
      mysql2: path.resolve(here, "../../node_modules/mysql2"),
    },
  },
});
