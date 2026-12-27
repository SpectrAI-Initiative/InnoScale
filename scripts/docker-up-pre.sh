#!/usr/bin/env bash
# Pre / parallel-pre VM. Same stack as online — gateway → web (SPA) + api
# (Fastify) — with OpenCode sessions in AGS sandboxes.
# See docs/ops/开发说明.md「预发环境」and docs/ops/平行预发构建.md.
#
#   ./scripts/docker-up-pre.sh                 # slug=pre (pre.innoscale.cn)
#   ./scripts/docker-up-pre.sh pre2            # parallel pre2.innoscale.cn
#   PRE_SLUG=pre3 ./scripts/docker-up-pre.sh
#   PRE_ENV_ONLY=true ./scripts/docker-up-pre.sh [slug]
#
# Requires production schemas (innoscale / innoscale_billing). AUTH_OIDC_REDIRECT_URI
# must match this slug's public host (never innoscale.cn). CONTROL_PLANE_ENV must
# equal the slug so sandbox / runtime rows stay isolated.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
export COMPOSE_PROJECT_NAME=innoscale

slug="${1:-${PRE_SLUG:-pre}}"
if [[ ! "$slug" =~ ^pre([0-9]+)?$ ]]; then
  echo "PRE slug must match pre / pre2 / pre3 / … (got \"$slug\")." >&2
  exit 1
fi
expected_host="${slug}.innoscale.cn"
env_file="$root/.env.docker.${slug}"
sealed_file="$root/config/secrets/docker.${slug}.env"
tls_dir="$root/deploy/tls-${slug}"
nginx_conf="$root/deploy/nginx/${slug}.conf"
pre_compose="$root/docker-compose.${slug}.yml"
https_compose="$root/docker-compose.https.${slug}.yml"
# Existing pre stack keeps its historical filenames when slug=pre.
if [[ "$slug" == "pre" ]]; then
  [[ -f "$pre_compose" ]] || pre_compose="$root/docker-compose.pre.yml"
  [[ -f "$https_compose" ]] || https_compose="$root/docker-compose.https.pre.yml"
  [[ -f "$nginx_conf" ]] || nginx_conf="$root/deploy/nginx/pre.conf"
  [[ -d "$tls_dir" ]] || tls_dir="$root/deploy/tls-pre"
fi

if [[ "${PRE_ENV_ONLY:-false}" != "true" ]]; then
  bash "$root/scripts/ssm-env.sh" materialize "$sealed_file" "$env_file"
fi
if [[ ! -f "$env_file" ]]; then
  echo "$env_file is missing. Materialize it from SSM (TENCENTCLOUD_SECRET_ID/KEY) or copy it here." >&2
  exit 1
fi
chmod 600 "$env_file"
export PRE_ENV_FILE="$env_file"
# Compose service env_file paths are relative to the compose file / project dir.
export PRE_ENV_FILE_REL=".env.docker.${slug}"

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

echo "==> checking dependencies (slug=$slug host=$expected_host)"
require_schema DATABASE_URL innoscale
require_schema BILLING_DATABASE_URL innoscale_billing
control_plane="$(read_env_value CONTROL_PLANE_ENV)"
if [[ "$control_plane" != "$slug" ]]; then
  echo "CONTROL_PLANE_ENV must be \"$slug\" on this VM (got \"${control_plane:-}\")." >&2
  exit 1
fi
echo "==> CONTROL_PLANE_ENV=$slug (sandbox / runtime rows isolated from prod and other pre stacks)"

redirect_uri="$(read_env_value AUTH_OIDC_REDIRECT_URI)"
# Local↔local / pre↔pre / prod↔prod: never let a pre stack register the prod callback.
case "$redirect_uri" in
  "https://${expected_host}/api/auth/oidc/callback"|"http://${expected_host}/api/auth/oidc/callback")
    echo "[ok] AUTH_OIDC_REDIRECT_URI matches $expected_host"
    ;;
  *)
    echo "AUTH_OIDC_REDIRECT_URI must be https://${expected_host}/api/auth/oidc/callback (got \"${redirect_uri:-}\")." >&2
    echo "Do not point a pre callback at innoscale.cn — that drops users onto production after login." >&2
    exit 1
    ;;
esac
if [[ "$redirect_uri" == *://innoscale.cn/* ]]; then
  echo "AUTH_OIDC_REDIRECT_URI must not use the production host on CONTROL_PLANE_ENV=$slug." >&2
  exit 1
fi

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

# Sandbox egress. A sandbox has no route to the internet, so it leaves through
# the squid proxy on this VM. The security-group rules, the AGS tool's proxy
# variables and the proxy's own client list all follow from this environment's
# tool and the address above, so they are ensured here rather than set by hand
# on every new pre VM. Already-correct stacks print four "ok" lines and change
# nothing. Rules are only ever added, never removed.
echo "==> sandbox egress (security groups + AGS tool proxy env)"
python3 "$root/scripts/ensure-sandbox-egress.py" \
  --env-file "$env_file" --relay-bind "$PRE_RELAY_BIND" \
  --render-dir "$root/.runtime/squid" --apply

# Its own compose project: in the `innoscale` project a later `up
# --remove-orphans` would tear the proxy down and every sandbox would silently
# lose the network.
echo "==> egress proxy on ${PRE_RELAY_BIND}:3128"
COMPOSE_PROJECT_NAME=innoscale-proxy docker compose --env-file "$env_file" \
  -f "$root/docker-compose.proxy.pre.yml" up -d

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
host_path="${host_path:-/data/innoscale-${slug}/research}"
mkdir -p "$host_path" 2>/dev/null || sudo mkdir -p "$host_path"

# ensure-base returns localhost/<tag> for BuildKit-safe FROM resolution.
base_image="$(bash "$root/scripts/docker-ensure-base.sh" | tail -n 1)"
export BASE_IMAGE="$base_image"
echo "==> using BASE_IMAGE=$BASE_IMAGE"

if [[ ! -f "$pre_compose" ]]; then
  echo "Missing $pre_compose (copy docker-compose.pre.yml for slug=$slug)." >&2
  exit 1
fi

# HTTPS once deploy/tls-<slug>/ has the certificate; the plain HTTP gateway otherwise.
# The env file has to agree: Secure cookies and an https:// callback go together with TLS.
if [[ -s "$tls_dir/fullchain.pem" && -s "$tls_dir/privkey.pem" ]]; then
  front=https
  if [[ ! -f "$https_compose" ]]; then
    echo "Missing $https_compose while TLS material exists in $tls_dir." >&2
    exit 1
  fi
  if [[ ! -f "$nginx_conf" ]]; then
    echo "Missing $nginx_conf (server_name must be $expected_host)." >&2
    exit 1
  fi
  front_file="$https_compose"
  export PRE_NGINX_CONF="$nginx_conf"
  export PRE_TLS_DIR="$tls_dir"
  [[ "$redirect_uri" == https://* && "$(read_env_value AUTH_COOKIE_SECURE)" == "true" ]] || {
    echo "$tls_dir has a certificate but AUTH_OIDC_REDIRECT_URI / AUTH_COOKIE_SECURE are not HTTPS." >&2; exit 1; }
else
  front=gateway
  front_file=docker-compose.gateway.online.yml
  [[ "$redirect_uri" == http://* ]] || {
    echo "AUTH_OIDC_REDIRECT_URI is https:// but $tls_dir has no certificate." >&2; exit 1; }
fi
compose=(docker compose --env-file "$env_file" -f docker-compose.yml -f "$pre_compose" -f "$front_file")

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
  probe=(curl -sk -o /dev/null -w '%{http_code}' --resolve "${expected_host}:443:127.0.0.1" "https://${expected_host}/api/workspaces")
else
  publish_port="$(read_env_value PUBLISH_PORT)"
  probe=(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${publish_port:-80}/api/workspaces")
fi
for _ in $(seq 1 60); do
  # 401 is the healthy answer without a session.
  if [[ "$("${probe[@]}")" == "401" ]]; then
    echo "[ok] $slug is up ($front → $expected_host)"
    exit 0
  fi
  sleep 3
done
echo "$slug did not answer through $front; see: docker logs innoscale-api" >&2
exit 1
