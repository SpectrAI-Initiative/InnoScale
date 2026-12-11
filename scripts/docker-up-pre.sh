#!/usr/bin/env bash
# Pre (预发) VM: pre.innoscale.cn. Same stack as online — gateway → web (SPA) +
# api (Fastify) — with OpenCode sessions in AGS sandboxes. See docs/开发说明.md「预发环境」.
#
#   ./scripts/docker-up-pre.sh            # materialize from SSM (needs TENCENTCLOUD_SECRET_ID/KEY), build, start
#   PRE_ENV_ONLY=true ./scripts/docker-up-pre.sh   # use the .env.docker.pre already on the VM
#
# Requires the production schemas (innoscale / innoscale_billing): pre shares
# workspaces, billing and COS with prod. A wrong URL would hit the retired
# innoscale_pre / innoscale_billing_pre databases and look "empty". Sandboxes
# stay on the pre AGS tool; CONTROL_PLANE_ENV=pre isolates sandbox rows.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export COMPOSE_PROJECT_NAME=innoscale

env_file="$root/.env.docker.pre"
sealed_file="$root/config/secrets/docker.pre.env"

if [[ "${PRE_ENV_ONLY:-false}" != "true" ]]; then
  bash "$root/scripts/ssm-env.sh" materialize "$sealed_file" "$env_file"
fi
if [[ ! -f "$env_file" ]]; then
  echo ".env.docker.pre is missing. Materialize it from SSM (TENCENTCLOUD_SECRET_ID/KEY) or copy it here." >&2
  exit 1
fi
chmod 600 "$env_file"

read_env_value() {
  awk -F= -v k="$1" '$1==k { print substr($0, index($0,"=")+1) }' "$env_file" | tail -1
}

require_schema() {
  local key="$1" expected="$2" url db
  url="$(read_env_value "$key")"
  if [[ "$url" != mysql://* ]]; then
    echo "$key must be a mysql://... connection string." >&2
    exit 1
  fi
  db="${url##*/}"; db="${db%%\?*}"
  if [[ "$db" != "$expected" ]]; then
    echo "$key points at database \"$db\"; pre must use \"$expected\" only." >&2
    exit 1
  fi
  echo "==> checking $key ($expected)"
  python3 "$root/scripts/assert-mysql-url.py" "$url"
}

echo "==> checking dependencies"
require_schema DATABASE_URL innoscale
require_schema BILLING_DATABASE_URL innoscale_billing
control_plane="$(read_env_value CONTROL_PLANE_ENV)"
if [[ "$control_plane" != "pre" ]]; then
  echo "CONTROL_PLANE_ENV must be \"pre\" on the pre VM (got \"${control_plane:-}\")." >&2
  exit 1
fi
echo "==> CONTROL_PLANE_ENV=pre (sandbox / runtime rows isolated from prod)"

token_url="$(read_env_value AUTH_OIDC_TOKEN_URL)"
if [[ "$token_url" =~ ^(https?://[^/]+/realms/[^/]+)/ ]]; then
  curl -fsS -o /dev/null --connect-timeout 10 "${BASH_REMATCH[1]}/.well-known/openid-configuration"
  echo "[ok] Keycloak reachable: ${BASH_REMATCH[1]}"
fi

# Sandboxes call the Relay on the VM's private address; bind api there only.
relay_url="$(read_env_value SANDBOX_RELAY_BASE_URL)"
if [[ "$relay_url" =~ ^http://([0-9.]+):8787/ ]]; then
  export PRE_RELAY_BIND="${BASH_REMATCH[1]}"
else
  echo "SANDBOX_RELAY_BASE_URL must be http://<pre VM private IP>:8787/relay/v1" >&2
  exit 1
fi
if ! ip -4 addr | grep -q "inet ${PRE_RELAY_BIND}/"; then
  echo "This VM does not own ${PRE_RELAY_BIND} (SANDBOX_RELAY_BASE_URL)." >&2
  exit 1
fi

# The OpenCode App the workspace page mounts. The official build is delivered as
# dist-app/<pin>/; until it is, PRE_ALLOW_PROBE_APP=true mounts the probe App.
pin="$(read_env_value OPENCODE_RUNTIME_PIN)"; pin="${pin:-2.4.3}"
if [[ ! -f "$root/public/opencode-app/$pin/manifest.json" ]]; then
  if [[ -f "$root/dist-app/$pin/manifest.json" ]]; then
    mkdir -p "$root/public/opencode-app" && cp -r "$root/dist-app/$pin" "$root/public/opencode-app/$pin"
  elif [[ "${PRE_ALLOW_PROBE_APP:-false}" == "true" ]]; then
    echo "[warn] no official OpenCode App build for $pin: mounting the probe App (not for acceptance)" >&2
    mkdir -p "$root/public/opencode-app/$pin"
    cp "$root/apps/api/src/smoke/probe-app/app.js" "$root/apps/api/src/smoke/probe-app/manifest.json" "$root/public/opencode-app/$pin/"
  else
    echo "public/opencode-app/$pin is missing. Deliver dist-app/$pin, or set PRE_ALLOW_PROBE_APP=true." >&2
    exit 1
  fi
fi

host_path="$(read_env_value HOST_WORKSPACE_PATH)"
host_path="${host_path:-/data/innoscale-pre/research}"
mkdir -p "$host_path" 2>/dev/null || sudo mkdir -p "$host_path"

base_image="${BASE_IMAGE:-${INNOSCALE_BASE_IMAGE:-innoscale-base:24.04-node24.22.3}}"
export BASE_IMAGE="$base_image"
if ! docker image inspect "$base_image" >/dev/null 2>&1; then
  echo "==> base image missing, building $base_image"
  bash "$root/scripts/docker-build-base.sh"
fi

# HTTPS once deploy/tls-pre/ has the certificate; the plain HTTP gateway otherwise.
# The env file has to agree: Secure cookies and an https:// callback go together with TLS.
redirect_uri="$(read_env_value AUTH_OIDC_REDIRECT_URI)"
if [[ -s "$root/deploy/tls-pre/fullchain.pem" && -s "$root/deploy/tls-pre/privkey.pem" ]]; then
  front=https
  front_file=docker-compose.https.pre.yml
  [[ "$redirect_uri" == https://* && "$(read_env_value AUTH_COOKIE_SECURE)" == "true" ]] || {
    echo "deploy/tls-pre has a certificate but AUTH_OIDC_REDIRECT_URI / AUTH_COOKIE_SECURE are not HTTPS." >&2; exit 1; }
else
  front=gateway
  front_file=docker-compose.gateway.online.yml
  [[ "$redirect_uri" == http://* ]] || {
    echo "AUTH_OIDC_REDIRECT_URI is https:// but deploy/tls-pre has no certificate." >&2; exit 1; }
fi
compose=(docker compose --env-file "$env_file" -f docker-compose.yml -f docker-compose.pre.yml -f "$front_file")

echo "==> building web + api"
"${compose[@]}" build web api

# Billing and business schemas are shared with production. --init and the api
# startup migrate path advance prod schema; only ship backward-compatible
# (expand-before-contract) migrations that already passed daily.
echo "==> billing schema (innoscale_billing; shared with prod)"
docker run --rm --env-file "$env_file" \
  -v "$root/scripts:/app/apps/api/scripts:ro" \
  -v "$root/drizzle-billing:/app/apps/api/drizzle-billing:ro" \
  --entrypoint node innoscale-api apps/api/scripts/migrate-billing-instance.mjs --init

echo "==> starting $front + web + api (business schema migrates when api starts; shared with prod)"
"${compose[@]}" up -d --remove-orphans web api "$front"
# Nginx resolves web/api once at start; rebuilt containers get new addresses.
"${compose[@]}" restart "$front"

if [[ "$front" == https ]]; then
  probe=(curl -sk -o /dev/null -w '%{http_code}' --resolve "pre.innoscale.cn:443:127.0.0.1" https://pre.innoscale.cn/api/workspaces)
else
  publish_port="$(read_env_value PUBLISH_PORT)"
  probe=(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${publish_port:-80}/api/workspaces")
fi
for _ in $(seq 1 60); do
  # 401 is the healthy answer without a session.
  if [[ "$("${probe[@]}")" == "401" ]]; then
    echo "[ok] pre is up ($front)"
    exit 0
  fi
  sleep 3
done
echo "pre did not answer through $front; see: docker logs innoscale-api" >&2
exit 1
