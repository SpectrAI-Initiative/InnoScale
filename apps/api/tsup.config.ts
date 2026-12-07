import path from "node:path";
import { defineConfig, type Options } from "tsup";

/**
 * Bundle only local source: relative imports and the `@/` alias (shared
 * `src/`). Node builtins and third-party packages stay external, including
 * packages that tsconfig `paths` point at `node_modules` so typecheck can
 * share one copy (`ai`, `drizzle-orm`, `mysql2`, …).
 */
export const externalizeThirdParty: NonNullable<Options["esbuildPlugins"]>[number] = {
  name: "externalize-third-party",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      if (args.kind === "entry-point") return;
      const spec = args.path.replace(/\\/g, "/");
      if (spec.startsWith("@/") || spec.startsWith(".")) return;
      if (path.isAbsolute(args.path)) {
        if (spec.includes("/node_modules/")) return { path: args.path, external: true };
        return;
      }
      return { path: args.path, external: true };
    });
  },
};

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  platform: "node",
  target: "esnext",
  sourcemap: true,
  clean: true,
  // `noExternal` stays unset: nothing from node_modules is forced into the bundle.
  skipNodeModulesBundle: true,
  esbuildPlugins: [externalizeThirdParty],
});
