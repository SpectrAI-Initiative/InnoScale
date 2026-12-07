#!/usr/bin/env bash
# Pre environment on a dedicated VM. Uses prod middleware, separate schemas/prefixes.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export COMPOSE_PROJECT_NAME=innoscale-pre

env_file="$root/.env.docker.pre"
sealed_file="$root/config/secrets/docker.pre.env"

if [[ ! -f "$sealed_file" ]]; then
  echo "Missing $sealed_file. Create SSM secret innoscale-docker-pre first." >&2
  exit 1
fi
if [[ "${INNOSCALE_SKIP_SSM_MATERIALIZE:-0}" == "1" && -f "$env_file" ]]; then
  echo "==> using existing .env.docker.pre (SSM materialize skipped)"
else
  bash "$root/scripts/ssm-env.sh" materialize "$sealed_file" "$env_file"
fi
chmod 600 "$env_file"

read_env_value() {
  local key="$1"
  awk -F= -v k="$key" '$1==k { print substr($0, index($0,"=")+1); found=1 } END { if (!found) exit 0 }' "$env_file" 2>/dev/null || true
}

assert_mysql_url() {
  local key="$1" label="$2" url
  url="$(read_env_value "$key" || true)"
  if [[ -z "$url" || "$url" == ssm:* ]]; then
    echo "$key is missing in .env.docker.pre. Set the $label MySQL URL before starting." >&2
    exit 1
  fi
  if [[ "$url" != mysql://* ]]; then
    echo "$key must be a mysql://... connection string." >&2
    exit 1
  fi
  echo "==> checking $label MySQL"
  python3 "$root/scripts/assert-mysql-url.py" "$url"
}

assert_oidc_issuer_ready() {
  local token_url discovery
  token_url="$(read_env_value AUTH_OIDC_TOKEN_URL || true)"
  discovery="http://81.68.171.226:8280/realms/innoscale/.well-known/openid-configuration"
  if [[ "$token_url" =~ ^(https?://[^/]+/realms/[^/]+)/ ]]; then
    discovery="${BASH_REMATCH[1]}/.well-known/openid-configuration"
  fi
  echo "==> checking prod Keycloak"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --connect-timeout 10 "$discovery"
  else
    echo "[warn] curl missing; skip Keycloak reachability check ($discovery)"
  fi
  echo "[ok] prod Keycloak ready: $discovery"
}

host_path="$(read_env_value HOST_WORKSPACE_PATH || true)"
host_path="${host_path:-/data/innoscale-pre/research}"
mkdir -p "$host_path"

echo "==> checking dependencies"
assert_mysql_url DATABASE_URL business
assert_mysql_url BILLING_DATABASE_URL billing
assert_oidc_issuer_ready

base_image="${BASE_IMAGE:-${INNOSCALE_BASE_IMAGE:-innoscale-base:24.04-node24.22.3}}"
export BASE_IMAGE="$base_image"
deps_image="${DEPS_IMAGE:-${INNOSCALE_DEPS_IMAGE:-innoscale-deps:24.04-node24.22.3}}"
export DEPS_IMAGE="$deps_image"
if ! docker image inspect "$base_image" >/dev/null 2>&1; then
  echo "==> base image missing, building $base_image"
  bash "$root/scripts/docker-build-base.sh"
fi
if ! docker image inspect "$deps_image" >/dev/null 2>&1; then
  echo "==> deps image missing, building $deps_image"
  bash "$root/scripts/docker-build-deps.sh"
fi

echo "==> starting pre app + gateway (HTTP)"
exec docker compose \
  --env-file "$env_file" \
  -f docker-compose.yml \
  -f docker-compose.pre.yml \
  -f docker-compose.gateway.pre.yml \
  up -d --build "$@"
