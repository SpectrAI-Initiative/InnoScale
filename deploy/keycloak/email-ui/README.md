# Email-only login UI

The `innoscale-email` theme is independent of the MFA/phone themes. The 3400
production replica uses it; existing 3000/8281 and production are unchanged.

It provides SIGN IN / SIGN UP, email-only signup, editable email navigation
that preserves the identifier in the existing sessionStorage key `is:identifier`,
centered mail notices, one visible password field, and an English device-logout
option. Password confirmation is still supplied to Keycloak's native validator.
Both mail notices provide Return to login as a small text link. Account fields
are edited in place: no separate "edit" action is shown on signup or password
reset, and the password screen keeps its "edit" action because the address there
is a read-only label. The reset screen's Return to login goes back to the
password step it was opened from, not to the identifier step; only a direct visit
falls back to restarting the flow.

## Production sync scope

1. Back up production realm/profile/flows/actions, themes, providers, Compose
   and gateway before applying changes. Keep production users and IDs intact.
2. Deploy `deploy/keycloak/themes/innoscale-email/` to the Keycloak host and mount
   it at `/opt/keycloak/themes/innoscale-email`.
3. Build the existing `providers/registration-resume` SPI and `email-ui/build.sh`
   against Keycloak 26.8.2. Mount both `innoscale-registration-resume.jar` and
   `innoscale-email-resume.jar` in `/opt/keycloak/providers/`. Restart Keycloak.
4. Apply `configure.py` to the explicitly selected production base URL using an
   existing authorized admin credential in `KC_ADMIN_PASSWORD`. The script hides
   first/last name in User Profile, copies the native registration flow and swaps
   in the resume action, disables its initial password step, and orders native
   VERIFY_EMAIL before UPDATE_PASSWORD. It selects `innoscale-email`.
5. Remove the temporary CSS/JS/HTML `sub_filter` content rewrites from the
   production gateway. Retain its upstream, domain, forwarded headers, timeouts
   and existing email action-token handoff route. Validate and reload Nginx.
6. Preserve production SMTP. The optional `--smtp-file` is used ONLY to choose
   an environment's own SMTP. Never deploy the private daily SMTP JSON to prod.

Theme and configuration tooling should be committed to Git. This change does
not require app TypeScript changes, business database migrations, or rebuilding
the application image. Git alone cannot apply Keycloak DB settings or mount the
SPI. Do not publish the unrelated MFA working-tree changes with this fix.

Example for the isolated daily only (password supplied securely in the shell):

```sh
python3 deploy/keycloak/email-ui/configure.py \
  --base http://127.0.0.1:3400/auth --user replica-admin \
  --smtp-file backups/production-replica-20261207/daily-smtp.json
```

The normal gateway must forward `/auth` to Keycloak without rewriting theme
content. Asset filenames differ from the older theme to avoid stale caches.
After modifying templates or theme.properties, restart only the selected
Keycloak. This script updates the existing realm; importing an old realm JSON
or replacing its database is not a deployment method.

Mail notices are centered and use a small text link to return. Form screens keep
the same left-aligned heading as the entry card. A credential-free account that
already verified its email is still sent through the mail proof below rather than
being allowed to set a password from the sign-in box. Generic errors return to
authentication; application links target the top-level page, avoiding an app
nested in the login iframe. The transient unknown-email error page is hidden while
navigating to signup, and a pending registration submits the signup form on its own
so the user never has to press "create account" to receive the continuation mail.

## Continue interrupted registration (December 5 contract)

Reference: docs/计费与Daily总验收.md §1 item 8 and §8.1 G04/G06/G10;
docs/用户与部署说明.md §1; commit 10bdedf's registration-resume SPI and
application /enter flow. The later MFA design document is not the release
baseline for this email-only environment.

- Unverified, enabled, local, credential-free account still waiting for
  VERIFY_EMAIL and UPDATE_PASSWORD: fork back to registration, reuse that user
  and resend the native verification mail (existing 60-second cooldown).
- Verified with no password: an email proof is still required to resume password
  setup from a fresh unauthenticated browser. Typing an address must never be
  enough to create its credential, so this branch reuses the same registration
  resume: it re-queues `VERIFY_EMAIL` and clears the verified flag, which makes
  Keycloak actually send the mail. Clicking the link restores the flag and lands
  on the set-password screen (`UPDATE_PASSWORD`), not on password recovery.
- Has a password: retain native password authentication. Once authenticated,
  the unchanged application resumes nickname/workspace setup only where missing.
- Existing authenticated application session: the homepage resumes missing
  nickname/workspace steps. No re-registration, user replacement or duplicate
  billing grant is introduced.

`innoscale-email-password-form` copies native PasswordForm behavior except for
that narrowly checked pending state. It never marks authentication successful and
never grants a credential itself. A fork clears the identified user; the existing
registration SPI and Keycloak VERIFY_EMAIL/UPDATE_PASSWORD enforce ownership
before login. `configure.py` binds a separate `innoscale-email-browser` flow and
preserves password/MFA execution ordering. Normal/federated/disabled/credential-
bearing users do not gain the pending-registration path. `check-flow.py` asserts
that neither the unverified nor the verified-credential-free fixture may reach
`UPDATE_PASSWORD` from the identifier screen.

No-mail local check: supply KC_ADMIN_PASSWORD, then run
`python3 deploy/keycloak/email-ui/check-flow.py`. It creates and cleans temporary
local-only fixtures; non-loopback destinations are rejected.

## Production cutover: execution order on an imported realm

`--import-realm` writes every `AUTHENTICATION_EXECUTION` with `PRIORITY = 0`, so
executions inside one subflow are ordered by row id rather than by intent. On
such a realm the newly added `innoscale-email-password-form` lands at index 0,
i.e. before `auth-username-form`. `raise-priority` / `lower-priority` cannot fix
it because they swap equal priorities, and there is no REST endpoint that writes
`priority`.

Symptom if it ships: the login endpoint answers HTTP 400 and users see an error
page instead of the email field.

Fix, after `configure.py` and before announcing the change:

```sql
UPDATE AUTHENTICATION_EXECUTION SET PRIORITY = 5
 WHERE AUTHENTICATOR = 'innoscale-email-password-form'
   AND FLOW_ID = (SELECT ID FROM AUTHENTICATION_FLOW WHERE ALIAS = '<browser-alias> browser-idf forms');
```

Then restart Keycloak (the authentication flow is cached in the realm cache).
Priority 5 puts the password form after the username form (0) and before the 2FA
subflow (10). `configure.py` now verifies this ordering and raises instead of
silently finishing, so a future replay on another imported realm fails fast.
