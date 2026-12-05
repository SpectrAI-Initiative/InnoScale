import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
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
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Third-party vendor libraries in public/ should not be linted
    "public/**",
    // Sphinx documentation build artifacts
    "docs/_build/**",
    // Generated administrator CLI output
    ".admin-cli/**",
    // The SPA lints itself with its own config (apps/web/eslint.config.mjs).
    // The control plane (apps/api) has none, so it stays under this config.
    "apps/web/**",
    // Control plane build output
    "apps/*/dist/**",
    // Local Sphinx virtual environment
    ".venv-docs/**",
    // Scratch git worktrees (AGENTS.md): each is a whole copy of the repository.
    ".worktrees/**",
    // Local runtime scratch of the same list (logs, samples, throwaway scripts).
    ".runtime/**",
    // Bundled skill scripts (not app TypeScript).
    "skills/**",
  ]),
]);

export default eslintConfig;
