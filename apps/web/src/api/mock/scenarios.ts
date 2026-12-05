/**
 * Every state the Agent area can be put into on purpose in mock mode, plus the
 * two knobs that select them from the browser: `?mock=<scenario>` switches the
 * scenario and `?app=<format>` picks which stand-in App build is loaded.
 */
export type MockScenario =
  | "ok"
  | "cold"
  | "quota"
  | "billing"
  | "forbidden"
  | "failed"
  | "unavailable"
  | "pin-mismatch"
  | "app-missing"
  | "legacy"
  | "billing-midway"
  | "session-expiry"
  | "sandbox-recycled"
  | "gateway-down";

export const MOCK_SCENARIOS: readonly MockScenario[] = [
  "ok",
  "cold",
  "quota",
  "billing",
  "forbidden",
  "failed",
  "unavailable",
  "pin-mismatch",
  "app-missing",
  "legacy",
  "billing-midway",
  "session-expiry",
  "sandbox-recycled",
  "gateway-down",
];

export function parseMockScenario(value: unknown): MockScenario {
  return MOCK_SCENARIOS.find((scenario) => scenario === value) ?? "ok";
}

/** Cookie the dev server reads the scenario from, set by visiting any page with `?mock=<scenario>`. */
export const MOCK_SCENARIO_COOKIE = "innoscale_mock_scenario";

/** How the stand-in App is embedded: a same-origin page in an iframe, or a module mounted in `#opencode-slot`. */
export type MockAppFormat = "iframe" | "module";

export const MOCK_APP_FORMATS: readonly MockAppFormat[] = ["iframe", "module"];

export function parseMockAppFormat(value: unknown): MockAppFormat {
  return MOCK_APP_FORMATS.find((format) => format === value) ?? "iframe";
}

/** Cookie the dev server reads the App format from, set by visiting any page with `?app=<format>`. */
export const MOCK_APP_COOKIE = "innoscale_mock_app";

/**
 * How long the scenarios wait before they change state. Tuned for a person
 * watching the page; tests inject their own clock.
 */
export const MOCK_TIMING = {
  /** Sandbox start after "continue" (`cold`, and recovery from other states). */
  startMs: 3_000,
  /** `billing-midway`: the account is suspended this long after the session first became ready. */
  billingMidwayMs: 25_000,
  /** `session-expiry`: the mock sign-in lives this long. */
  sessionExpiryMs: 25_000,
  /** `sandbox-recycled`: the sandbox is recycled this long after the session first became ready. */
  recycleMs: 30_000,
} as const;
