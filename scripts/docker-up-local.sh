#!/usr/bin/env bash
# Local entrypoint on Ubuntu.
# Uses cloud daily MySQL + cloud daily Keycloak; builds/starts app + Nginx gateway.
# Browser stays on http://127.0.0.1:3000; /auth is proxied to daily Keycloak.
# Does NOT start host MySQL, Compose MySQL, or local Keycloak.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
# Keep container/image names on product brand, not the host folder name.
export COMPOSE_PROJECT_NAME=innoscale

env_file="$root/.env.docker.local"
sealed_file="$root/config/secrets/docker.local.env"
default_oidc_issuer='http://127.0.0.1:3000/auth/realms/innoscale'
default_oidc_authorize_url='http://127.0.0.1:3000/auth/realms/innoscale/protocol/openid-connect/auth'
default_oidc_token_url='http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/token'
default_oidc_jwks_url='http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/certs'
default_oidc_userinfo_url='http://101.35.141.189:8280/realms/innoscale/protocol/openid-connect/userinfo'
default_oidc_upstream_discovery='http://101.35.141.189:8280/realms/innoscale/.well-known/openid-configuration'
default_oidc_client_id='innoscale-daily'

read_env_value() {
  local key="$1"
  awk -F= -v k="$key" '$1==k { print substr($0, index($0,"=")+1); found=1 } END { if (!found) exit 0 }' "$env_file" 2>/dev/null || true
}

set_env_value() {
  local key="$1"
  local value="$2"
  local tmp
  tmp="$(mktemp)"
  if [[ -f "$env_file" ]] && grep -qE "^${key}=" "$env_file"; then
    awk -F= -v k="$key" -v v="$value" '
      $1==k { print k "=" v; next }
      { print }
    ' "$env_file" >"$tmp"
  else
    if [[ -f "$env_file" ]]; then
      cat "$env_file" >"$tmp"
    else
      : >"$tmp"
    fi
    printf '%s=%s\n' "$key" "$value" >>"$tmp"
  fi
  mv "$tmp" "$env_file"
  chmod 600 "$env_file" 2>/dev/null || true
}

tcp_ready() {
  local host="$1"
  local port="$2"
  if command -v nc >/dev/null 2>&1; then
    nc -z "$host" "$port" >/dev/null 2>&1
    return $?
  fi
  (echo >/dev/tcp/"$host"/"$port") >/dev/null 2>&1
}

assert_mysql_url() {
  local key="$1"
  local label="$2"
  local required="${3:-1}"
  local url
  url="$(read_env_value "$key" || true)"
  if [[ -z "$url" || "$url" == ssm:* ]]; then
    if [[ "$required" == "1" ]]; then
      echo "$key is missing. Materialize config/secrets/docker.local.env from SSM first." >&2
      exit 1
    fi
    echo "[ok] $key unset; $label stays on business DB fallback"
    return 0
  fi
  if [[ "$url" != mysql://* ]]; then
    echo "$key must be a mysql://... cloud daily connection string." >&2
    exit 1
  fi
  if [[ "$url" =~ @(host\.docker\.internal|127\.0\.0\.1|localhost)[:/] ]]; then
    echo "$key still points at a local MySQL host. Use the cloud daily instance." >&2
    exit 1
  fi
  echo "==> checking cloud daily $label MySQL"
  # Prefer Node (always present for this repo). Keep the .py twin for manual use.
  node "$root/scripts/assert-mysql-url.mjs" "$url"
}

assert_database_ready() {
  assert_mysql_url DATABASE_URL business 1
  assert_mysql_url BILLING_DATABASE_URL billing 1
}

needs_same_origin_oidc() {
  local issuer="$1"
  [[ -z "$issuer" ]] && return 0
  [[ "$issuer" == *localhost:8280* || "$issuer" == *127.0.0.1:8280* ]] && return 0
  [[ "$issuer" == *101.35.141.189:8280* ]] && return 0
  return 1
}

ensure_opencode_runtime_env() {
  local previous_password="${1:-}"
  local previous_relay_key="${2:-}"
  local runtime password relay_key
  runtime="$(read_env_value AGENT_RUNTIME || true)"
  if [[ -z "$runtime" ]]; then
    echo "AGENT_RUNTIME is missing after materialize. Set it in config/secrets/docker.local.env (acceptance expects opencode)." >&2
    exit 1
  fi
  case "$runtime" in
    legacy|opencode) ;;
    *)
      echo "AGENT_RUNTIME must be legacy|opencode (got '$runtime'). Refusing to start." >&2
      exit 1
      ;;
  esac

  password="$(read_env_value OPENCODE_PASSWORD || true)"
  if [[ -z "$password" ]]; then
    if [[ -n "$previous_password" ]]; then
      password="$previous_password"
    else
      password="$(openssl rand -hex 24)"
    fi
    set_env_value OPENCODE_PASSWORD "$password"
    echo "[ok] OPENCODE_PASSWORD -> generated/preserved for local sidecar"
  fi

  relay_key="$(read_env_value RELAY_KEY || true)"
  if [[ -z "$relay_key" ]]; then
    if [[ -n "$previous_relay_key" ]]; then
      relay_key="$previous_relay_key"
    else
      relay_key="$(openssl rand -hex 32)"
    fi
    set_env_value RELAY_KEY "$relay_key"
    echo "[ok] RELAY_KEY -> generated/preserved for model relay"
  fi

  if [[ -z "$(read_env_value OPENCODE_FORCE_DENY || true)" ]] && ! grep -qE '^OPENCODE_FORCE_DENY=' "$env_file" 2>/dev/null; then
    set_env_value OPENCODE_FORCE_DENY ""
  fi

  echo "[ok] AGENT_RUNTIME=$runtime"
}

ensure_cloud_oidc() {
  local issuer client_id
  issuer="$(read_env_value AUTH_OIDC_ISSUER || true)"
  client_id="$(read_env_value AUTH_OIDC_CLIENT_ID || true)"
  if needs_same_origin_oidc "$issuer"; then
    set_env_value AUTH_OIDC_ISSUER "$default_oidc_issuer"
    set_env_value AUTH_OIDC_AUTHORIZE_URL "$default_oidc_authorize_url"
    set_env_value AUTH_OIDC_TOKEN_URL "$default_oidc_token_url"
    set_env_value AUTH_OIDC_JWKS_URL "$default_oidc_jwks_url"
    set_env_value AUTH_OIDC_USERINFO_URL "$default_oidc_userinfo_url"
    issuer="$default_oidc_issuer"
    echo "[ok] AUTH_OIDC_* -> same-origin /auth + upstream token/jwks"
  else
    echo "[ok] AUTH_OIDC_ISSUER kept: $issuer"
  fi
  if [[ -z "$client_id" || "$client_id" == "innoscale-local" ]]; then
    set_env_value AUTH_OIDC_CLIENT_ID "$default_oidc_client_id"
    echo "[ok] AUTH_OIDC_CLIENT_ID -> $default_oidc_client_id"
  fi
  # App no longer runs Keycloak; clear leftover local identity-db keys if present.
  local key
  for key in KC_DB KC_DB_URL KC_DB_USERNAME KC_DB_PASSWORD; do
    if grep -qE "^${key}=" "$env_file" 2>/dev/null; then
      set_env_value "$key" ""
    fi
  done
}

assert_oidc_issuer_ready() {
  local token_url discovery
  token_url="$(read_env_value AUTH_OIDC_TOKEN_URL || true)"
  discovery="$default_oidc_upstream_discovery"
  if [[ "$token_url" =~ ^(https?://[^/]+/realms/[^/]+)/ ]]; then
    discovery="${BASH_REMATCH[1]}/.well-known/openid-configuration"
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -fsS -o /dev/null --connect-timeout 10 "$discovery"; then
      echo "[ok] cloud Keycloak ready: $discovery"
      return
    fi
  elif command -v wget >/dev/null 2>&1; then
    if wget -q -O /dev/null --timeout=10 "$discovery"; then
      echo "[ok] cloud Keycloak ready: $discovery"
      return
    fi
  else
    echo "[warn] curl/wget missing; skip Keycloak reachability check ($discovery)"
    return
  fi
  echo "Cloud Keycloak is not reachable at $discovery. Local startup no longer starts Keycloak." >&2
  exit 1
}

assert_http_ready() {
  local port="$1"
  local url="http://127.0.0.1:${port}/login"
  local i
  for i in $(seq 1 45); do
    if command -v curl >/dev/null 2>&1; then
      if curl -fsS -o /dev/null "$url"; then
        echo "[ok] app ready: $url"
        return
      fi
    elif command -v wget >/dev/null 2>&1; then
      if wget -q -O /dev/null "$url"; then
        echo "[ok] app ready: $url"
        return
      fi
    else
      if tcp_ready 127.0.0.1 "$port"; then
        echo "[ok] app port open: 127.0.0.1:${port}"
        return
      fi
    fi
    sleep 2
  done
  echo "App did not become ready at $url" >&2
  exit 1
}

if [[ "${INNOSCALE_LOCAL_ENV_ONLY:-false}" == "true" && ! -f "$env_file" ]]; then
  echo "Local env file is required when INNOSCALE_LOCAL_ENV_ONLY=true." >&2
  exit 1
fi

# Preserve sidecar secrets across SSM materialize (sealed file does not own them).
previous_opencode_password="$(read_env_value OPENCODE_PASSWORD || true)"
previous_relay_key="$(read_env_value RELAY_KEY || true)"

if [[ -f "$sealed_file" && "${INNOSCALE_LOCAL_ENV_ONLY:-false}" != "true" ]]; then
  bash "$root/scripts/ssm-env.sh" materialize "$sealed_file" "$env_file"
fi

if [[ ! -f "$sealed_file" && ! -f "$env_file" ]]; then
  secret="$(openssl rand -base64 32 | tr -d '\n')"
  opencode_password="$(openssl rand -hex 24)"
  relay_key="$(openssl rand -hex 32)"
  cat > "$env_file" <<EOF
# 本地 Docker。只改这一个文件。
# 启动：./scripts/docker-up-local.sh
# 浏览器：http://127.0.0.1:3000
PUBLISH_PORT=3000
HOST_WORKSPACE_PATH=./workspace
WORKSPACE_ROOTS=/research
AUTH_MODE=local
# Keycloak OIDC against the cloud daily IdP. Application client settings only.
AUTH_OIDC_PROVIDER=keycloak
AUTH_OIDC_ENABLED=true
AUTH_OIDC_ISSUER=${default_oidc_issuer}
AUTH_OIDC_CLIENT_ID=${default_oidc_client_id}
AUTH_OIDC_CLIENT_SECRET=
AUTH_OIDC_REDIRECT_URI=http://127.0.0.1:3000/api/auth/oidc/callback
AUTH_OIDC_ALLOW_HTTP=true
AUTH_OIDC_AUTHORIZE_URL=${default_oidc_authorize_url}
AUTH_OIDC_TOKEN_URL=${default_oidc_token_url}
AUTH_OIDC_JWKS_URL=${default_oidc_jwks_url}
AUTH_OIDC_USERINFO_URL=${default_oidc_userinfo_url}
AUTH_OIDC_SCOPE=
AUTH_OIDC_REQUIRE_NONCE=true
AUTH_OIDC_REQUIRE_EMAIL_VERIFIED=true
AUTH_SINGLE_ADMIN=false
AUTH_COOKIE_SECURE=false
AUTH_SECRET=${secret}
DEEPSEEK_API_KEY=none
DEEPSEEK_BASE_URL=https://tokenhub.tencentmaas.com/v1
LLM_PROVIDER=deepseek
LLM_MODEL=deepseek-v4.1-flash
# Prefer SSM materialize for DATABASE_URL / BILLING_DATABASE_URL (cloud daily MySQL).
DATABASE_URL=
BILLING_DATABASE_URL=
BILLING_ENFORCEMENT_ENABLED=true
BILLING_FREE_GRANT_ENABLED=true
BILLING_FREE_GRANT_UNTIL=2027-01-01T23:59:59+08:00
BILLING_PERIOD_FREE_CREDITS=5000
COS_BUCKET=
COS_REGION=ap-shanghai
COS_KEY_PREFIX=agent
COS_SECRET_ID=
COS_SECRET_KEY=
# Agent 运行时：legacy = Next 进程内的 AI SDK 循环；opencode = 经控制面 apps/api 的 OpenCode 2.1.4（见 docs/开发说明.md）。
AGENT_RUNTIME=opencode
# 仅 opencode 需要：sidecar 密码与模型中转密钥。两处都要有值才能启动 opencode 运行时。
OPENCODE_PASSWORD=${opencode_password}
RELAY_KEY=${relay_key}
# 可选：逗号分隔的工具动作名，Gateway 在每个 OpenCode 会话里拒绝它们。留空不拒绝。
OPENCODE_FORCE_DENY=
EOF
  chmod 600 "$env_file"
  echo "Created .env.docker.local"
fi

# Materialize overwrites the runtime env file; re-assert cloud OIDC + OpenCode keys afterwards.
ensure_cloud_oidc
ensure_opencode_runtime_env "$previous_opencode_password" "$previous_relay_key"

host_path="$(read_env_value HOST_WORKSPACE_PATH || true)"
host_path="${host_path:-./workspace}"
mkdir -p "$host_path"

echo "==> checking dependencies"
assert_database_ready
echo "==> checking cloud daily Keycloak"
assert_oidc_issuer_ready
publish_port="$(read_env_value PUBLISH_PORT || true)"
publish_port="${publish_port:-3000}"

docker compose --env-file "$env_file" -f docker-compose.yml -f docker-compose.local.yml stop mysql >/dev/null 2>&1 || true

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

# AGENT_RUNTIME=opencode needs the "opencode" Compose profile (api + opencode services).
agent_runtime="$(read_env_value AGENT_RUNTIME || true)"
if [[ "${agent_runtime,,}" == "opencode" ]]; then
  export COMPOSE_PROFILES="${COMPOSE_PROFILES:+${COMPOSE_PROFILES},}opencode"
  echo "Agent runtime: opencode (starting api + opencode sidecar)"
fi

compose_files=(-f docker-compose.yml -f docker-compose.local.yml -f docker-compose.gateway.local.yml)
if [[ "${INNOSCALE_LOCAL_HTTPS:-false}" == "true" ]]; then
  if [[ ! -s "$root/deploy/tls-local/fullchain.pem" ]]; then
    echo "Run 'bash scripts/local-tls.sh' before INNOSCALE_LOCAL_HTTPS=true." >&2
    exit 1
  fi
  compose_files+=(-f docker-compose.https.local.yml)
  echo "Local HTTPS enabled: https://localhost:8443 (also http://127.0.0.1:${publish_port} via gateway)"
fi

echo "==> building and starting app + gateway (cloud daily MySQL, same-origin /auth)"
docker compose \
  --env-file "$env_file" \
  "${compose_files[@]}" \
  up -d --build "$@"

echo "==> verifying services"
assert_http_ready "$publish_port"
if command -v curl >/dev/null 2>&1; then
  if curl -fsS -o /dev/null --connect-timeout 10 \
    "http://127.0.0.1:${publish_port}/auth/realms/innoscale/.well-known/openid-configuration"; then
    echo "[ok] same-origin /auth ready via gateway"
  else
    echo "[warn] gateway /auth probe failed; check deploy/nginx/gateway.local.conf and daily Keycloak" >&2
  fi
fi
echo "http://127.0.0.1:${publish_port}"
