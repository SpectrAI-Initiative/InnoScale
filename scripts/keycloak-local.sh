#!/usr/bin/env bash
# Deprecated. Keycloak is cloud-hosted (daily / prod CVMs). Local docker-up no longer starts it.
set -euo pipefail
cat <<'EOF'
keycloak-local.sh is retired.

Identity is the Tencent Cloud Keycloak stack:
  daily browser issuer  http://127.0.0.1:3000/auth/realms/innoscale  (client innoscale-daily)
  daily upstream        http://101.35.141.189:8280/realms/innoscale
  prod  browser issuer  http://122.51.68.243:3000/auth/realms/innoscale  (client innoscale-prod)
  prod  upstream        http://81.68.171.226:8280/realms/innoscale

Local app startup: ./scripts/docker-up-local.sh
It only checks that the cloud daily issuer is reachable; it does not start
Keycloak, Mailpit, or a local identity MySQL on :3307.

Credentials: Desktop/innoscale-keycloak-daily-prod.txt
Docs: docs/keycloak-local.md
EOF
exit 1
