#!/usr/bin/env bash
# 构建 InnoScale 身份镜像：主题 + 插件 + Keycloak 一起打包。
#
#   bash deploy/keycloak/image/build.sh                 # tag: innoscale-keycloak:<git短sha>
#   IMAGE=... TAG=dev bash deploy/keycloak/image/build.sh
#
# 依赖：docker、python3、curl；不需要本地 JDK（插件在 Keycloak 镜像里编译）。
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
kcroot="$(cd "$here/.." && pwd)"
repo="$(cd "$kcroot/../.." && pwd)"
revision="$(git -C "$repo" rev-parse HEAD)"
read -r source_sha source_dirty < <(python3 "$here/source-state.py" --plain)
default_tag="$(git -C "$repo" rev-parse --short HEAD)"
if [ "$source_dirty" = "true" ]; then
  default_tag="$default_tag-dirty-${source_sha:0:12}"
fi
tag="${TAG:-$default_tag}"
image="${IMAGE:-innoscale-keycloak}:${tag}"

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/providers"

echo "== 1/4 编译自研 SPI"
bash "$kcroot/providers/registration-resume/build.sh" "$stage/providers" >/dev/null

bash "$kcroot/email-ui/build.sh" "$stage/providers" >/dev/null

echo "== 2/4 拉取并校验第三方插件"
bash "$kcroot/oneid-auth/fetch-providers.sh" "$stage/providers" | sed 's/^/   /'

bash "$kcroot/providers/identity-gate/build.sh" "$stage/providers" >/dev/null

echo "== 3/4 准备构建上下文"
cp "$here/Dockerfile" "$stage/Dockerfile"
rsync -a --exclude '.DS_Store' --exclude '.*.swp' "$kcroot/themes/" "$stage/themes/"

echo "== 4/4 docker build -> $image"
docker build \
  --build-arg KEYCLOAK_VERSION="${KEYCLOAK_VERSION:-26.8.2}" \
  --label "org.innoscale.identity.sms=tencent-v1" \
  --label "org.opencontainers.image.revision=$revision" \
  --label "org.innoscale.identity.source-sha256=$source_sha" \
  --label "org.innoscale.identity.source-dirty=$source_dirty" \
  --label "org.opencontainers.image.version=$tag" \
  --label "org.opencontainers.image.title=innoscale-keycloak" \
  -t "$image" "$stage"

read -r after_sha _ < <(python3 "$here/source-state.py" --plain)
if [ "$after_sha" != "$source_sha" ]; then
  echo "Identity source changed during build; do not publish this image. Rebuild from a stable checkout." >&2
  exit 1
fi
echo "built $image (source=$source_sha dirty=$source_dirty)"
