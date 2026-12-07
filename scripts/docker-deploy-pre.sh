#!/usr/bin/env bash
# Deploy a specific ref to the pre VM: fetch, build, start, health check.
# Usage: ./scripts/docker-deploy-pre.sh [origin/main]
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
ref="${1:-origin/main}"
export COMPOSE_PROJECT_NAME=innoscale-pre

if [[ -n "$(git status --porcelain)" ]]; then
  echo "Working tree is dirty; refusing to deploy. Commit or stash first." >&2
  exit 1
fi

echo "==> fetching origin"
git fetch origin
echo "==> checking out $ref (detached)"
git checkout --detach "$ref"

if docker image inspect innoscale-pre-innoscale:latest >/dev/null 2>&1; then
  echo "==> tagging previous image for rollback"
  docker tag innoscale-pre-innoscale:latest innoscale-pre:rollback
fi

echo "==> starting pre"
bash "$root/scripts/docker-up-pre.sh"

env_file="$root/.env.docker.pre"
publish_port="$(awk -F= '$1=="PUBLISH_PORT" { print $2 }' "$env_file" 2>/dev/null || true)"
publish_port="${publish_port:-80}"

echo "==> health check"
if ! curl -fsS --connect-timeout 5 --max-time 20 \
  -H 'Host: pre.innoscale.cn' \
  "http://127.0.0.1:${publish_port}/api/health" >/dev/null; then
  echo "Health check failed; keeping containers for inspection." >&2
  docker compose --env-file "$env_file" \
    -f docker-compose.yml -f docker-compose.pre.yml -f docker-compose.gateway.pre.yml logs --tail=80 innoscale >&2 || true
  if docker image inspect innoscale-pre:rollback >/dev/null 2>&1; then
    echo "Rolling back to the previous image..." >&2
    docker tag innoscale-pre:rollback innoscale-pre-innoscale:latest
    docker compose --env-file "$env_file" \
      -f docker-compose.yml -f docker-compose.pre.yml -f docker-compose.gateway.pre.yml \
      up -d --no-build || true
  fi
  exit 1
fi

echo "[ok] pre is up at http://pre.innoscale.cn/ (health passed)"
