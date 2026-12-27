# Keycloak deployment files

[Identity operations](../../docs/ops/Keycloak.md) · [User and workspace isolation](../../docs/architecture/用户与数据隔离.md)

Daily and production run separate cloud Keycloak services. Pre-production uses the production realm. Application settings use `AUTH_OIDC_*`. Keep `KC_DB_*` in the identity service.

The login theme lives in [themes/innoscale](themes/innoscale/) and the registration provider in [providers/registration-resume](providers/registration-resume/). Local product startup connects to Daily. Generated `runtime/` files are private.

## Email-first signup and the handoff theme

Check the application callback and the `innoscale/login` theme together. Each has its own deployment process. Keep cross-origin framing blocked and leave Direct Access Grants off.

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
4. Use a fresh Daily test email. Open `/register` or the homepage login
   control, submit the email on the Keycloak page, follow the verification
   link, set a password, then set a display nickname in the application.
   Nicknames are not part of Keycloak credentials and may repeat.

To roll back, restore the previous theme and the saved User Profile document.
Do not replace or reimport the realm database to apply these settings.
