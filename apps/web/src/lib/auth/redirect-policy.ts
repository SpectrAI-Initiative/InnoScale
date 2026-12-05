import type { PublicUser } from "@/types/auth";

type AuthRole = PublicUser["role"];

// eslint-disable-next-line no-control-regex -- detecting control characters is the purpose of this pattern
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

/**
 * Only same-origin paths may be used as a post-login destination. Open redirects
 * via "//host", backslashes, control characters or their encoded forms are rejected.
 */
export function resolveSafeRedirectPath(value: string | null | undefined, fallback = "/"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//")) {
    return fallback;
  }
  if (value.includes("\\") || CONTROL_CHAR_PATTERN.test(value)) {
    return fallback;
  }

  try {
    const decoded = decodeURIComponent(value);
    if (decoded.startsWith("//") || decoded.includes("\\") || CONTROL_CHAR_PATTERN.test(decoded)) {
      return fallback;
    }
  } catch {
    return fallback;
  }

  return value;
}

function isAdministratorPath(path: string): boolean {
  const pathname = path.split(/[?#]/, 1)[0];

  try {
    const decoded = decodeURIComponent(pathname);
    const normalized = new URL(decoded, "http://innoscale.local").pathname;
    return normalized === "/admin" || normalized.startsWith("/admin/");
  } catch {
    return false;
  }
}

export function resolveRoleAwareRedirectPath(
  value: string | null | undefined,
  role: AuthRole,
  fallback = "/",
): string {
  const safeFallback = resolveSafeRedirectPath(fallback, "/");
  const allowedFallback = role === "user" && isAdministratorPath(safeFallback)
    ? "/"
    : safeFallback;
  const resolved = resolveSafeRedirectPath(value, allowedFallback);

  return role === "user" && isAdministratorPath(resolved)
    ? allowedFallback
    : resolved;
}
