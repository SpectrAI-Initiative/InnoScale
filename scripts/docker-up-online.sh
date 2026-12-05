#!/usr/bin/env bash
# Online Ubuntu VM. Publishes port 3000 on the VM network interface.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export COMPOSE_PROJECT_NAME=innoscale

env_file="$root/.env.docker.online"
sealed_file="$root/config/secrets/docker.online.env"

if [[ -f "$sealed_file" ]]; then
  bash "$root/scripts/ssm-env.sh" materialize "$sealed_file" "$env_file"
fi

if [[ ! -f "$sealed_file" && ! -f "$env_file" ]]; then
  secret="$(openssl rand -base64 32 | tr -d '\n')"
  cat > "$env_file" <<EOF
# 线上 Docker。只改这一个文件。
# 启动：./scripts/docker-up-online.sh
# 浏览器：http://innoscale.cn（HTTPS 就绪后为 https://innoscale.cn）
PUBLISH_PORT=80
HOST_WORKSPACE_PATH=/data/innoscale/research
WORKSPACE_ROOTS=/research
AUTH_MODE=local
AUTH_OIDC_PROVIDER=keycloak
AUTH_OIDC_ENABLED=true
# Billing: free grant + enforcement on (aligned with Daily §7.2 acceptance).
BILLING_ENFORCEMENT_ENABLED=true
BILLING_FREE_GRANT_ENABLED=true
BILLING_FREE_GRANT_UNTIL=2027-01-01T23:59:59+08:00
BILLING_PERIOD_FREE_CREDITS=5000
AUTH_OIDC_ISSUER=http://innoscale.cn/auth/realms/innoscale
AUTH_OIDC_CLIENT_ID=innoscale-prod
AUTH_OIDC_CLIENT_SECRET=
AUTH_OIDC_REDIRECT_URI=http://innoscale.cn/api/auth/oidc/callback
# Keycloak 尚未挂 HTTPS 时允许 HTTP issuer；证书就绪后改为 false，并把 ISSUER / REDIRECT 换成 https://innoscale.cn。
AUTH_OIDC_ALLOW_HTTP=true
AUTH_OIDC_AUTHORIZE_URL=http://innoscale.cn/auth/realms/innoscale/protocol/openid-connect/auth
AUTH_OIDC_TOKEN_URL=http://81.68.171.226:8280/realms/innoscale/protocol/openid-connect/token
AUTH_OIDC_JWKS_URL=http://81.68.171.226:8280/realms/innoscale/protocol/openid-connect/certs
AUTH_OIDC_USERINFO_URL=http://81.68.171.226:8280/realms/innoscale/protocol/openid-connect/userinfo
AUTH_OIDC_SCOPE=
AUTH_OIDC_REQUIRE_NONCE=true
AUTH_OIDC_REQUIRE_EMAIL_VERIFIED=true
AUTH_SINGLE_ADMIN=false
AUTH_COOKIE_SECURE=false
AUTH_SECRET=${secret}
# 必填：腾讯云业务 MySQL 内网连接串（库 innoscale）。
# 身份库由独立的 prod Keycloak CVM 使用，不写进本应用 env。
DATABASE_URL=
# 必填：腾讯云计费 MySQL 内网连接串（实例 innoscale-billing-prod / 库 innoscale_billing）。
BILLING_DATABASE_URL=
DEEPSEEK_API_KEY=none
DEEPSEEK_BASE_URL=https://tokenhub.tencentmaas.com/v1
LLM_PROVIDER=deepseek
LLM_MODEL=deepseek-v4.1-flash
COS_BUCKET=
COS_REGION=ap-shanghai
COS_KEY_PREFIX=agent
COS_SECRET_ID=
COS_SECRET_KEY=
TOKENHUB_SECRET_ID=
TOKENHUB_SECRET_KEY=
TOKENHUB_REGION=ap-guangzhou
# Agent 运行时：legacy = Next 进程内的 AI SDK 循环；opencode = 经控制面 apps/api 的 OpenCode 2.1.4。
# 启用 opencode 前：补齐 OPENCODE_PASSWORD 与 RELAY_KEY（可选 OPENCODE_FORCE_DENY），并以 COMPOSE_PROFILES=opencode 启动（见 docs/开发说明.md）。
AGENT_RUNTIME=legacy
EOF
  chmod 600 "$env_file"
  echo "Created .env.docker.online — set DATABASE_URL, DEEPSEEK_API_KEY, AUTH_OIDC_CLIENT_SECRET before starting."
fi

read_env_value() {
  local key="$1"
  awk -F= -v k="$key" '$1==k { print substr($0, index($0,"=")+1); found=1 } END { if (!found) exit 0 }' "$env_file" 2>/dev/null || true
}

assert_mysql_url() {
  local key="$1"
  local label="$2"
  local required="${3:-true}"
  local url
  url="$(read_env_value "$key" || true)"
  if [[ -z "$url" || "$url" == ssm:* ]]; then
    if [[ "$required" == "true" ]]; then
      echo "$key is missing in .env.docker.online. Set the $label MySQL URL before starting." >&2
      exit 1
    fi
    echo "[ok] $key unset; $label stays on business DB fallback"
    return 0
  fi
  if [[ "$url" != mysql://* ]]; then
    echo "$key must be a mysql://... connection string." >&2
    exit 1
  fi
  echo "==> checking $label MySQL"
  python3 "$root/scripts/assert-mysql-url.py" "$url"
}

assert_database_ready() {
  assert_mysql_url DATABASE_URL business true
  assert_mysql_url BILLING_DATABASE_URL billing true
}

assert_oidc_issuer_ready() {
  local token_url discovery
  token_url="$(read_env_value AUTH_OIDC_TOKEN_URL || true)"
  discovery="http://81.68.171.226:8280/realms/innoscale/.well-known/openid-configuration"
  if [[ "$token_url" =~ ^(https?://[^/]+/realms/[^/]+)/ ]]; then
    discovery="${BASH_REMATCH[1]}/.well-known/openid-configuration"
  fi
  echo "==> checking cloud prod Keycloak"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS -o /dev/null --connect-timeout 10 "$discovery"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O /dev/null --timeout=10 "$discovery"
  else
    echo "[warn] curl/wget missing; skip Keycloak reachability check ($discovery)"
    return
  fi
  echo "[ok] cloud Keycloak ready: $discovery"
}

host_path="$(read_env_value HOST_WORKSPACE_PATH || true)"
host_path="${host_path:-/data/innoscale/research}"
mkdir -p "$host_path"

echo "==> checking dependencies"
assert_database_ready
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
  echo "==> deps image missing, building $deps_image (skips npm ci in app build)"
  bash "$root/scripts/docker-build-deps.sh"
fi

# Once TLS material exists the HTTPS Nginx front has to stay in every start.
# Otherwise use the HTTP gateway so /auth stays same-origin on the published port.
compose_files=(-f docker-compose.yml -f docker-compose.online.yml)
if [[ -s "$root/deploy/tls/fullchain.pem" && -s "$root/deploy/tls/privkey.pem" ]]; then
  compose_files+=(-f docker-compose.https.yml)
  echo "TLS material found in deploy/tls: including the HTTPS overlay (same-origin /auth)."
else
  compose_files+=(-f docker-compose.gateway.online.yml)
  echo "No TLS material in deploy/tls: starting HTTP gateway (same-origin /auth on :${PUBLISH_PORT:-80})." >&2
fi

exec docker compose \
  --env-file "$env_file" \
  "${compose_files[@]}" \
  up -d --build "$@"

