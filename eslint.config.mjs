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
  globalIgnores([
    ".next/**",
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
