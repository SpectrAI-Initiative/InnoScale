#!/usr/bin/env bash
set -euo pipefail
tmp=$(mktemp -d)
name="pre2-gateway-test-$$"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$tmp/privkey.pem" -out "$tmp/fullchain.pem" \
  -days 1 -subj '/CN=localhost' -addext 'subjectAltName=DNS:localhost' 2>/dev/null
sed -e 's/web:80;/127.0.0.1:38480;/' -e 's/api:8787;/127.0.0.1:38787;/' \
  -e 's/listen 443 /listen 127.0.0.1:38443 /' -e 's/listen 80;/listen 127.0.0.1:38481;/' \
  -e 's/server_name .*;/server_name localhost;/' deploy/nginx/pre.conf > "$tmp/default.conf"
cp deploy/nginx/upgrade.conf "$tmp/"
# Render the optional relay include for the isolated HTTPS test.
if [[ -f deploy/nginx/00-relay-ext.conf.template ]]; then
  sed -e 's/${RELAY_EXT_ALLOW}//g' -e 's/${RELAY_EXT_KEY}/ci-disabled/g' -e 's/${RELAY_KEY}/ci-placeholder/g' \
    deploy/nginx/00-relay-ext.conf.template > "$tmp/00-relay-ext.conf"
fi
python3 -m http.server --directory apps/web/dist --bind 127.0.0.1 38480 >"$tmp/web.log" 2>&1 &
web=$!
apps/api/node_modules/.bin/tsx .github/pre2/auth.ts &
api=$!
trap 'kill "$web" "$api" 2>/dev/null || true; docker logs --tail 7 "$name" || true; docker rm -f "$name" >/dev/null 2>&1 || true' EXIT
args=(--network host -v "$tmp:/etc/nginx/conf.d:ro" -v "$tmp:/etc/nginx/tls:ro" nginx:stable-alpine)
docker run --rm "${args[@]}" nginx -t
docker run -d -e NGINX_ENTRYPOINT_QUIET_LOGS=1 --name "$name" "${args[@]}"
url=https://localhost:38443
request=(curl -q4sS --noproxy '*' --max-time 5 --cacert "$tmp/fullchain.pem")
"${request[@]}" --retry 4 --retry-all-errors --retry-delay 1 -f "$url/" >/dev/null
"${request[@]}" --retry 15 --retry-all-errors --retry-delay 1 -f "$url/api/auth/oidc/config" | python3 -c 'import sys,json; assert "enabled" in json.load(sys.stdin)'
for path in auth/me workspaces; do
  result=$("${request[@]}" -o "$tmp/response" -D "$tmp/headers" -w '%{http_code} %{content_type}' "$url/api/$path")
  [[ "$result" == "401 application/json"* ]]
  if grep -iq "^www-authenticate:" "$tmp/headers"; then exit 1; fi
  python3 -m json.tool < "$tmp/response" >/dev/null
done
