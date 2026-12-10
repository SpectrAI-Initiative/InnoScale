#!/usr/bin/env bash
# Restart the api with one acceptance setting, run its gate tests, restore.
#   bash env/run-gates-env.sh cap1|ttl60|mode-off|ckpt-off
# Run on the acceptance host from accept/dialogue-lifecycle-selenium, venv active.
set -euo pipefail
name="${1:?cap1|ttl60|mode-off|ckpt-off}"
root="$(cd "$(dirname "$0")/../../.." && pwd)"
env_file="$root/.env.docker.local"
case "$name" in
  cap1) kv="SANDBOX_MAX_INSTANCES=1" ;;
  ttl60) kv="SANDBOX_IDLE_TTL_SEC=60" ;;
  mode-off) kv="SANDBOX_MODE=off" ;;
  ckpt-off) kv="SANDBOX_CHECKPOINTS=off" ;;
  *) echo "unknown setting $name" >&2; exit 2 ;;
esac
key="${kv%%=*}"
backup="$(mktemp)"; cp "$env_file" "$backup"; chmod 600 "$backup"
restore() { cp "$backup" "$env_file"; rm -f "$backup"; restart; }
restart() {
  (cd "$root" && docker compose --env-file "$env_file" -f docker-compose.yml -f docker-compose.local.yml \
     -f docker-compose.gateway.local.yml ${INNOSCALE_EXTRA_COMPOSE:+-f $INNOSCALE_EXTRA_COMPOSE} up -d --no-deps --force-recreate api >/dev/null)
  for _ in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8787/health && break; sleep 2; done
  curl -fsS -o /dev/null http://127.0.0.1:8787/health || { echo "api did not come back" >&2; return 1; }
  # The gateway's nginx resolved the old api container's address; recreate it too.
  docker restart innoscale-gateway-1 >/dev/null
  for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3000/login && return 0; sleep 2; done
  echo "gateway did not come back" >&2; return 1
}
trap restore EXIT
grep -v "^${key}=" "$backup" > "$env_file"; echo "$kv" >> "$env_file"
restart
echo "==> api restarted with $kv"
ACCEPT_GATE_ENV="$name" python -m pytest tests/test_21_gates_env.py -m gates "${@:2}"
