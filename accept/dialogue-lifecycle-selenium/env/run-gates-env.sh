#!/usr/bin/env bash
# Restart the api with one acceptance setting, run its gate tests, restore.
#   bash env/run-gates-env.sh cap1|ttl60|mode-off|ckpt-off|breaker|ctimeout|l1-pages|n2-docker|n2-local [pytest args]
# Run on the acceptance host from accept/dialogue-lifecycle-selenium, venv active.
# n2-* expect the api to refuse to start: the script does not wait for it to come back.
set -euo pipefail
name="${1:?setting name}"
root="$(cd "$(dirname "$0")/../../.." && pwd)"
env_file="$root/.env.docker.local"
expect_down=0
case "$name" in
  cap1) kvs=("SANDBOX_MAX_INSTANCES=1") ;;
  ttl60) kvs=("SANDBOX_IDLE_TTL_SEC=60") ;;
  mode-off) kvs=("SANDBOX_MODE=off") ;;
  ckpt-off) kvs=("SANDBOX_CHECKPOINTS=off") ;;
  # S5: every create fails (no such tool); the breaker opens after 2 samples.
  breaker) kvs=("SANDBOX_AGS_TOOL_NAME=innoscale-accept-no-such-tool" "SANDBOX_BREAKER_MIN_SAMPLES=2" "SANDBOX_BREAKER_COOLDOWN_SEC=300") ;;
  # S5: AGS often starts within 5s, so also point the data plane nowhere: the instance
  # starts, its health check never answers, and the create runs out of its budget.
  ctimeout) kvs=("SANDBOX_CREATE_TIMEOUT_SEC=5" "SANDBOX_AGS_DOMAIN=accept-unreachable.invalid") ;;
  # L3: one message a page, at most 3 pages a runtime session.
  l1-pages) kvs=("L1_SYNC_PAGE_LIMIT=1" "L1_SYNC_MAX_PAGES=3") ;;
  # N2: an online-shaped config must not run sandboxes on the app host.
  n2-docker) kvs=("SANDBOX_PROVIDER=docker" "SANDBOX_DOCKER_ALLOWED=false"); expect_down=1 ;;
  n2-local) kvs=("SANDBOX_MODE=local_exec"); expect_down=1 ;;
  *) echo "unknown setting $name" >&2; exit 2 ;;
esac
backup="$(mktemp)"; cp "$env_file" "$backup"; chmod 600 "$backup"
restore() { cp "$backup" "$env_file"; rm -f "$backup"; expect_down=0; restart; }
restart() {
  (cd "$root" && docker compose --env-file "$env_file" -f docker-compose.yml -f docker-compose.local.yml \
     -f docker-compose.gateway.local.yml ${INNOSCALE_EXTRA_COMPOSE:+-f $INNOSCALE_EXTRA_COMPOSE} up -d --no-deps --force-recreate api >/dev/null)
  if [ "$expect_down" = 1 ]; then sleep 20; return 0; fi
  for _ in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8787/health && break; sleep 2; done
  curl -fsS -o /dev/null http://127.0.0.1:8787/health || { echo "api did not come back" >&2; return 1; }
  # The gateway's nginx resolved the old api container's address; recreate it too.
  docker restart innoscale-gateway-1 >/dev/null
  for _ in $(seq 1 30); do curl -fsS -o /dev/null http://127.0.0.1:3000/login && return 0; sleep 2; done
  echo "gateway did not come back" >&2; return 1
}
trap restore EXIT
cp "$backup" "$env_file"
for kv in "${kvs[@]}"; do
  key="${kv%%=*}"
  grep -v "^${key}=" "$env_file" > "$env_file.tmp" || true
  cat "$env_file.tmp" > "$env_file"; rm -f "$env_file.tmp"
  echo "$kv" >> "$env_file"
done
restart
echo "==> api restarted with ${kvs[*]}"
ACCEPT_GATE_ENV="$name" python -m pytest tests/test_21_gates_env.py -m gates "${@:2}"
