#!/usr/bin/env bash
# Build and deploy the email profile to the local 3000 gateway only.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
kc=deploy/keycloak
envfile="$kc/realm/.env.local"
test -f "$envfile"
report=$(mktemp -d "${TMPDIR:-/tmp}/innoscale-email.XXXXXXXX")
echo "Local backup and deployment report: $report"
cp "$envfile" "$report/before.env"
if docker inspect innoscale-identity-mysql-1 >/dev/null 2>&1; then
  docker exec innoscale-identity-mysql-1 sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqldump -uroot --single-transaction --no-tablespaces keycloak' > "$report/before.sql"
fi
if [[ -z "${EMAIL_IMAGE:-}" ]]; then
  tag="email-$(git rev-parse --short HEAD)-$(date +%Y%m%d%H%M%S)"
  (umask 022; IMAGE=innoscale-keycloak TAG="$tag" bash "$kc/image/build.sh")
  EMAIL_IMAGE="innoscale-keycloak:$tag"
fi
python3 - "$envfile" "$report/local.env" "$EMAIL_IMAGE" <<'PY'
import sys
from pathlib import Path
src, out, image = sys.argv[1:]
config = dict(KC_IMAGE=image, KC_HOSTNAME='http://127.0.0.1:3000/auth', SMS_SERVICE='dummy')
lines = [s for s in Path(src).read_text().splitlines() if s.partition('=')[0].strip() not in config]
Path(out).write_text('\n'.join(lines + [f'{k}={v}' for k,v in config.items()])+'\n')
PY
python3 -B "$kc/deploy.py" workstation --env-file "$report/local.env" --report-dir "$report" --apply
cp "$report/local.env" "$envfile"
echo 'Email profile ready at http://127.0.0.1:3000'
