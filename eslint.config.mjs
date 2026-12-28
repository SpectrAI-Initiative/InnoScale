import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

const eslintConfig = defineConfig([
  {
    files: ["**/*.{ts,tsx,mjs}"],
    extends: [js.configs.recommended, tseslint.configs.recommended],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    // Plain Node scripts, run with `node` outside any bundler or tsconfig.
    // typescript-eslint switches `no-undef` off for .ts because the compiler
    // already resolves names; .mjs gets no such pass, so without naming the
    // runtime's own globals here every `console` or `process` reads as
    // undefined. The SPA lints itself and resource/ is ignored, so every .mjs
    // this config still sees is a Node script.
    files: ["**/*.mjs"],
    languageOptions: {
      globals: {
        AbortController: "readonly",
        AbortSignal: "readonly",
        Buffer: "readonly",
        TextDecoder: "readonly",
        URL: "readonly",
        console: "readonly",
        fetch: "readonly",
        performance: "readonly",
        process: "readonly",
        setTimeout: "readonly",
      },
    },
  },
  globalIgnores([
    "out/**",
    "build/**",
    "public/**",
    "docs/_build/**",
    ".admin-cli/**",
    // The SPA lints itself with apps/web/eslint.config.mjs.
    // The control plane (apps/api) has none, so it stays under this config.
    "apps/web/**",
    "apps/*/dist/**",
    ".venv-docs/**",
    ".worktrees/**",
    ".runtime/**",
    "skills/**",
    "resource/**",
  ]),
]);

export default eslintConfig;
