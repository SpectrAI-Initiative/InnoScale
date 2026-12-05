/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Fallback for AGENT_RUNTIME when the control plane config endpoint is absent: "legacy" | "opencode". */
  readonly VITE_AGENT_RUNTIME?: string;
  /** "1" enables the in-browser mock API in development builds. */
  readonly VITE_API_MOCK?: string;
  /** Outcome the mock runtime serves: ok | cold | quota | billing | forbidden | failed | unavailable | pin-mismatch. */
  readonly VITE_MOCK_RUNTIME_SCENARIO?: string;
  /** Where the official OpenCode App artifacts are served (default "/opencode-app"). */
  readonly VITE_OPENCODE_APP_BASE_URL?: string;
  /** Same-origin Agent Gateway base (default "/api/opencode"). */
  readonly VITE_OPENCODE_GATEWAY_URL?: string;
  /** URL of the legacy Next app, linked from the legacy-mode notice. */
  readonly VITE_LEGACY_APP_URL?: string;
  readonly VITE_SUPPORT_EMAIL?: string;
  readonly VITE_APP_VERSION?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
