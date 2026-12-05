#!/usr/bin/env bash
# Build innoscale-deps (base + node_modules) for app image builds and docker-check.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

base="${INNOSCALE_BASE_IMAGE:-innoscale-base:24.04-node24.22.3}"
tag="${INNOSCALE_DEPS_IMAGE:-innoscale-deps:24.04-node24.22.3}"
registry="${NPM_REGISTRY:-https://registry.npmmirror.com}"
case "$(uname -m)" in
  aarch64|arm64) default_platform=linux/arm64 ;;
  *) default_platform=linux/amd64 ;;
esac
platform="${INNOSCALE_PLATFORM:-$default_platform}"

if ! docker image inspect "$base" >/dev/null 2>&1; then
  echo "==> base missing, building $base"
  bash "$root/scripts/docker-build-base.sh"
fi

echo "==> building deps image $tag from $base"
echo "    platform=$platform"
if docker buildx version >/dev/null 2>&1; then
  docker buildx build \
    --platform "$platform" \
    -f Dockerfile.deps \
    -t "$tag" \
    --build-arg "BASE_IMAGE=$base" \
    --build-arg "NPM_REGISTRY=$registry" \
    --build-arg "CANVAS_BINARY_HOST=https://registry.npmmirror.com/-/binary/canvas" \
    --load \
    .
else
  docker build \
    --platform "$platform" \
    -f Dockerfile.deps \
    -t "$tag" \
    --build-arg "BASE_IMAGE=$base" \
    --build-arg "NPM_REGISTRY=$registry" \
    --build-arg "CANVAS_BINARY_HOST=https://registry.npmmirror.com/-/binary/canvas" \
    .
fi

echo "[ok] $tag"
docker image inspect "$tag" --format '{{.Id}} {{.Size}}'
