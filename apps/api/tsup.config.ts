import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "esnext",
  sourcemap: true,
  clean: true,
  // Runtime dependencies are installed in the image; only the app code is
  // bundled, including the shared modules under src/lib.
  packages: "external",
});
