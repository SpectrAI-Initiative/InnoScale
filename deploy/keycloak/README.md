# Keycloak deployment files

Runtime identity is the Tencent Cloud Keycloak stack (daily / prod CVMs). The
application no longer starts Keycloak or identity MySQL locally. Browsers reach
Keycloak through the app Nginx gateway at same-origin `/auth` (upstream Keycloak
stays on `:8280` root paths; `KC_HOSTNAME` includes the `/auth` frontend path).
See `docs/keycloak-local.md` and the architecture diagrams in
`docs/开发说明.md` / `docs/用户与部署说明.md`.

These files remain as reference / offline salvage only:

- `compose.identity.yml`: Keycloak + Mailpit; database is external
- `compose.yml`: legacy local stack
- `init.py` / `smoke.py`: realm helpers for a salvage stack
- `themes/innoscale`: login theme used on the cloud CVMs
- `runtime/`: generated private data; excluded from Git and Docker contexts

App env uses `AUTH_OIDC_*` only. Do not put `KC_DB_*` into
`config/secrets/docker.*.env`.

## Email-first signup and the handoff theme

Deploy the application and the `innoscale/login` theme as a pair. The guest
dialog embeds the real same-origin OneID form. The full-page entry opens it
directly. Keep cross-origin framing blocked and leave Direct Access Grants off.

1. In Daily, export the realm User Profile configuration from
   `GET /admin/realms/innoscale/users/profile` and keep the original for rollback.
2. Run `python3 deploy/keycloak/email-first-profile.py < profile.json > profile-email-first.json`.
   Review the diff, then apply the result to that same endpoint with an authorized
   realm administration account. The update makes first and last name optional
   and hides them from users. Keep email as the login identifier and leave
   Verify email enabled.
3. Deploy the theme folder to the Keycloak server and reload the theme using
   its normal deployment path. The password page shows one input in a browser
   with scripts enabled. Keycloak continues to validate its native form and
   password policy.
4. Use a fresh Daily test email. Open the app registration entry, submit the
   email, follow the Mailpit link, set a password, then set a display nickname
   in the application. Test login from the guest dialog and from the full page.
   Nicknames are not part of OneID credentials and may repeat.

To roll back, restore the previous theme and the saved User Profile document.
Do not replace or reimport the realm database to apply these settings.
