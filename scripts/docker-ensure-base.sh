#!/usr/bin/env bash
# Ensure the shared innoscale-base image exists locally.
# Order: local tag → pull from CCR → build from Dockerfile.base.
# Prints the canonical short tag on the last line for callers that need it.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

tag_suffix="24.04-node24.22.3"
local_image="${INNOSCALE_BASE_IMAGE:-innoscale-base:${tag_suffix}}"
# Allow BASE_IMAGE to override when it is already a short/local name.
if [[ -n "${BASE_IMAGE:-}" && "$BASE_IMAGE" != localhost/* && "$BASE_IMAGE" != */* ]]; then
  local_image="$BASE_IMAGE"
fi
remote_image="${INNOSCALE_BASE_REMOTE:-ccr.ccs.tencentyun.com/innoscale/innoscale-base:${tag_suffix}}"
# If the operator already pointed BASE_IMAGE / INNOSCALE_BASE_IMAGE at CCR, pull that.
if [[ "${INNOSCALE_BASE_IMAGE:-}" == ccr.ccs.tencentyun.com/* ]]; then
  remote_image="$INNOSCALE_BASE_IMAGE"
  local_image="innoscale-base:${tag_suffix}"
fi
if [[ "${BASE_IMAGE:-}" == ccr.ccs.tencentyun.com/* ]]; then
  remote_image="$BASE_IMAGE"
  local_image="innoscale-base:${tag_suffix}"
fi

have_image() {
  docker image inspect "$1" >/dev/null 2>&1
}

if have_image "$local_image"; then
  echo "==> base image ready: $local_image"
  echo "$local_image"
  exit 0
fi

if have_image "$remote_image"; then
  echo "==> tagging local $local_image from $remote_image"
  docker tag "$remote_image" "$local_image"
  echo "$local_image"
  exit 0
fi

echo "==> base image missing locally; trying CCR pull: $remote_image"
if docker pull "$remote_image"; then
  docker tag "$remote_image" "$local_image"
  echo "==> base image ready from CCR: $local_image"
  echo "$local_image"
  exit 0
fi

echo "==> CCR pull failed; building $local_image from Dockerfile.base" >&2
INNOSCALE_BASE_IMAGE="$local_image" bash "$root/scripts/docker-build-base.sh"
echo "$local_image"
