#!/usr/bin/env bash
# Stop the pre environment. Data volume and workspace are kept.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export COMPOSE_PROJECT_NAME=innoscale-pre
if [[ ! -f .env.docker.pre ]]; then
  echo "Missing .env.docker.pre; run scripts/docker-up-pre.sh at least once." >&2
  exit 1
fi
exec docker compose \
  --env-file .env.docker.pre \
  -f docker-compose.yml -f docker-compose.pre.yml -f docker-compose.gateway.pre.yml \
  down "$@"
