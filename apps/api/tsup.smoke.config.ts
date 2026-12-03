import { defineConfig } from "tsup";

// The smoke run's entry (src/smoke/main.ts), built by scripts/opencode-smoke.sh
// with `npm run build:smoke` into dist-smoke. Kept apart from `dist`, so the
// image never contains it; the folder is ignored by git and by Docker.
export default defineConfig({
  entry: ["src/smoke/main.ts"],
  outDir: "dist-smoke",
  format: ["esm"],
  platform: "node",
  target: "esnext",
  sourcemap: true,
  clean: true,
  packages: "external",
});
