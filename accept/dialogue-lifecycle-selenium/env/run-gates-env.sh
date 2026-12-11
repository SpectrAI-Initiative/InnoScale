#!/usr/bin/env bash
# Restart the api with one acceptance setting, run its gate tests, restore.
#   bash env/run-gates-env.sh cap1|ttl60|mode-off|ckpt-off|breaker|ctimeout|l1-pages|l1-budget|force-deny|relay-prep|relay-rotate|n2-docker|n2-local|n2-default [pytest args]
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
  # N2: the docker provider with SANDBOX_DOCKER_ALLOWED left out: the default must refuse.
  n2-default) kvs=("SANDBOX_PROVIDER=docker" "-SANDBOX_DOCKER_ALLOWED"); expect_down=1 ;;
  # L3: one message a page and a 0.2s export budget: a page takes ~25ms, so the budget runs out before 30 pages do.
  l1-budget) kvs=("L1_SYNC_PAGE_LIMIT=1" "L1_SYNC_BUDGET_MS=200") ;;
  # G3: forced deny rules the Gateway merges into every session it creates or updates.
  force-deny) kvs=("OPENCODE_FORCE_DENY=webfetch") ;;
  # S6: relay-prep binds a session (no restart); relay-rotate restarts with a new RELAY_KEY.
  relay-prep) kvs=() ;;
  relay-rotate) kvs=("RELAY_KEY=accept-rotated-$(openssl rand -hex 16)") ;;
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
  key="${kv%%=*}"; key="${key#-}"
  grep -v "^${key}=" "$env_file" > "$env_file.tmp" || true
  cat "$env_file.tmp" > "$env_file"; rm -f "$env_file.tmp"
  # "-KEY" leaves KEY out, so the api falls back to its default.
  case "$kv" in -*) ;; *) echo "$kv" >> "$env_file" ;; esac
done
if [ "${#kvs[@]}" -gt 0 ]; then restart; fi
echo "==> api running with: ${kvs[*]:-(unchanged)}"
ACCEPT_GATE_ENV="$name" python -m pytest tests/test_21_gates_env.py -m gates "${@:2}"
