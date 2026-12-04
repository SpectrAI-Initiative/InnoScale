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
  // Business code must not import the vendored OpenCode tree (the requirement says so three times): the
  // runtime is reached through the sandbox image and the Gateway, never linked into the app. `src/**`,
  // `apps/**` and `scripts/**` are the business code; the vendored tree itself is linted by its own tools.
  // A syntax selector rather than `no-restricted-imports`, which reads neither a dynamic `import()` nor a
  // `require()` against its patterns: this one sees every way a module can be brought in.
  {
    files: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", "apps/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}", "scripts/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: [
            ":matches(ImportDeclaration, ExportNamedDeclaration, ExportAllDeclaration, ImportExpression, TSImportType)[source.value=/resource\\/opencode\\/upstream/]",
            "CallExpression[callee.name='require'][arguments.0.type='Literal'][arguments.0.value=/resource\\/opencode\\/upstream/]",
          ].join(", "),
          message:
            "Business code must not import resource/opencode/upstream: the OpenCode runtime runs in its own image and is reached through the Gateway.",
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
    // Local Sphinx virtual environment
    ".venv-docs/**",
    // Vendored OpenCode is checked by its own toolchain; only resource/opencode/tools is linted here
    "resource/opencode/upstream/**",
    "resource/opencode/overlays/**",
    "resource/opencode/.build/**",
    "resource/opencode/.cache/**",
    "resource/opencode/dist-app/**",
  ]),
]);

export default eslintConfig;
