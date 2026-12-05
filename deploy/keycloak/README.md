# Keycloak deployment files

Runtime identity is the Tencent Cloud Keycloak stack (daily / prod CVMs). The
application no longer starts Keycloak or identity MySQL locally. Browsers reach
Keycloak through the app Nginx gateway at same-origin `/auth` (upstream Keycloak
stays on `:8280` root paths; `KC_HOSTNAME` includes the `/auth` frontend path).
See `docs/keycloak-local.md` and the architecture diagrams in
`docs/开发说明.md` / `docs/用户与部署说明.md`.

`themes/innoscale` is the login theme source for both cloud Keycloak CVMs.
Copy it to `/opt/innoscale-keycloak/themes/innoscale` on the Keycloak host
(mounted at `/opt/keycloak/themes/innoscale`). The container runs `start`,
which caches themes, so restart `innoscale-keycloak-identity-keycloak-1`
after the copy. Until that restart, login and registration keep requesting
`css/innoscale.css`.

These files remain as reference / offline salvage only:

- `compose.identity.yml`: Keycloak + Mailpit; database is external
- `compose.yml`: legacy local stack
- `init.py` / `smoke.py`: realm helpers for a salvage stack
- `themes/innoscale`: login theme source; copy to the cloud CVM and restart Keycloak after updates
- `runtime/`: generated private data; excluded from Git and Docker contexts

App env uses `AUTH_OIDC_*` only. Do not put `KC_DB_*` into
`config/secrets/docker.*.env`.
