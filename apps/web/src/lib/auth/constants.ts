export const AUTH_SESSION_COOKIE = "INNOSCALE_session";
export const AUTH_SESSION_EXPIRES_COOKIE = "INNOSCALE_session_expires";
export const AUTH_SESSION_SIGNATURE_COOKIE = "INNOSCALE_session_sig";

export const AUTH_SESSION_DAYS = 30;
export const AUTH_SESSION_REFRESH_DAYS = 7;

/** Keycloak appends this after app-initiated SSO logout (`keycloakLogoutUrl`). */
export const SIGNED_OUT_OIDC_STATE = "innoscale-signed-out";
