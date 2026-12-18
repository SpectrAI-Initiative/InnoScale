#!/usr/bin/env bash
# 把 realm.yaml 幂等地应用到目标 Keycloak。
#
#   deploy/keycloak/realm/apply.sh                 # 用 .env.local（本地自测）
#   ENV_FILE=deploy/keycloak/realm/.env.daily deploy/keycloak/realm/apply.sh
#
# 只改差量；没有变更时会打印 "no changes"。用户数据不在 realm.yaml 里，
# 这个脚本不会碰 users / credentials / sessions。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
kcroot="$(cd "$here/.." && pwd)"
repo="$(cd "$kcroot/../.." && pwd)"
env_file="${ENV_FILE:-$here/.env.local}"

if [ ! -f "$env_file" ]; then
  echo "找不到 $env_file；先 cp $here/env.local.example $here/.env.local 并改值" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a

KC_IMAGE="${KC_IMAGE:-innoscale-keycloak:$(git -C "$repo" rev-parse --short HEAD)}"
export KC_IMAGE

compose=(docker compose -f "$kcroot/compose.dev.yml")
if [ "${WITH_LOCAL_DB:-0}" = "1" ]; then
  compose+=(-f "$kcroot/compose.local-db.yml")
fi
if [ "${KC_IMAGE_ONLY:-0}" = "1" ]; then
  compose+=(-f "$kcroot/compose.image.yml")
fi

echo "== 应用 realm.yaml -> ${KEYCLOAK_URL:-http://keycloak:8080}"
"${compose[@]}" run --rm realm-apply
