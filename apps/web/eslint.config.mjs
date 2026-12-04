import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import react from "eslint-plugin-react";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

// The root ESLint config belongs to the Next app. apps/web is a separate package
// with its own config, using the same plugin families as the root one.
export default defineConfig([
  // `mock-app` is the dev-only stand-in for the official OpenCode App (Solid); it has its own tsconfig.
  globalIgnores(["dist", "node_modules", "public", ".mock-app", "mock-app"]),
  {
    settings: {
      react: { version: "detect" },
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      react.configs.flat.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2022,
      globals: { ...globals.browser, ...globals.es2022 },
    },
    rules: {
      // The automatic JSX runtime makes an in-scope React import unnecessary.
      "react/react-in-jsx-scope": "off",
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
    // shadcn primitives ship variants next to their components, as upstream does.
    files: ["src/components/ui/**/*.{ts,tsx}"],
    rules: {
      "react-refresh/only-export-components": "off",
    },
  },
  {
    // Prompt templates spell out LaTeX (\[...\], \cite{...}) inside template literals on purpose.
    files: ["src/lib/deep-research/prompt-builders/**/*.ts"],
    rules: {
      "no-useless-escape": "off",
    },
  },
  {
    // Build tooling and the dev-only mock server run in Node.
    files: ["vite.config.ts", "vite.mock.ts", "vitest.config.ts", "src/api/mock/**/*.ts"],
    languageOptions: {
      globals: { ...globals.node, ...globals.es2022 },
    },
  },
]);
