#!/usr/bin/env bash
# Build the reusable InnoScale Docker base image (Ubuntu + Node + build tools + api apt).
# Optional: INNOSCALE_BASE_PUSH=1 (or --push) tags and pushes to CCR after build.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

push=0
for arg in "$@"; do
  case "$arg" in
    --push) push=1 ;;
    -h|--help)
      echo "Usage: $0 [--push]"
      echo "  INNOSCALE_BASE_IMAGE   local tag (default innoscale-base:24.04-node24.22.3)"
      echo "  INNOSCALE_BASE_REMOTE  CCR ref (default ccr.ccs.tencentyun.com/innoscale/innoscale-base:…)"
      echo "  INNOSCALE_BASE_PUSH=1  same as --push"
      exit 0
      ;;
  esac
done
if [[ "${INNOSCALE_BASE_PUSH:-}" == "1" || "${INNOSCALE_BASE_PUSH:-}" == "true" ]]; then
  push=1
fi

tag_suffix="24.04-node24.22.3"
tag="${INNOSCALE_BASE_IMAGE:-innoscale-base:${tag_suffix}}"
remote="${INNOSCALE_BASE_REMOTE:-ccr.ccs.tencentyun.com/innoscale/innoscale-base:${tag_suffix}}"
ubuntu_image="${UBUNTU_IMAGE:-docker.1ms.run/library/ubuntu:24.04}"
apt_mirror="${APT_MIRROR:-mirrors.aliyun.com}"
npm_registry="${NPM_REGISTRY:-https://registry.npmmirror.com}"
node_dist_url="${NODE_DIST_URL:-https://cdn.npmmirror.com/binaries/node}"

case "$(uname -m)" in
  aarch64|arm64) default_platform=linux/arm64 ;;
  *) default_platform=linux/amd64 ;;
esac
platform="${INNOSCALE_PLATFORM:-$default_platform}"

echo "==> building base image $tag"
echo "    UBUNTU_IMAGE=$ubuntu_image"
echo "    APT_MIRROR=$apt_mirror"
echo "    platform=$platform"

export DOCKER_BUILDKIT=1
if docker buildx version >/dev/null 2>&1; then
  docker buildx build \
    --platform "$platform" \
    --progress=plain \
    -f Dockerfile.base \
    -t "$tag" \
    --build-arg "UBUNTU_IMAGE=$ubuntu_image" \
    --build-arg "NODE_VERSION=24.22.3" \
    --build-arg "NODE_DIST_URL=$node_dist_url" \
    --build-arg "APT_MIRROR=$apt_mirror" \
    --build-arg "NPM_REGISTRY=$npm_registry" \
    --load \
    .
else
  docker build \
    --platform "$platform" \
    --progress=plain \
    -f Dockerfile.base \
    -t "$tag" \
    --build-arg "UBUNTU_IMAGE=$ubuntu_image" \
    --build-arg "NODE_VERSION=24.22.3" \
    --build-arg "NODE_DIST_URL=$node_dist_url" \
    --build-arg "APT_MIRROR=$apt_mirror" \
    --build-arg "NPM_REGISTRY=$npm_registry" \
    .
fi

echo "[ok] $tag"
docker image inspect "$tag" --format '{{.Id}} {{.Size}}'

if [[ "$push" -eq 1 ]]; then
  login="$root/scripts/docker-ccr-login.sh"
  if [[ -f "$login" ]]; then
    echo "==> ensuring CCR login before push"
    bash "$login"
  fi
  echo "==> tagging and pushing $remote"
  docker tag "$tag" "$remote"
  docker push "$remote"
  short="${tag#localhost/}"
  docker tag "$tag" "localhost/${short}" >/dev/null
  echo "[ok] pushed $remote"
fi
