#!/usr/bin/env bash
# Ensure the shared innoscale-base image exists locally.
# Order: local tag → pull from CCR → build from Dockerfile.base.
# Tags short name + localhost/<short>. Prints the BuildKit-safe ref for this host:
# Linux Engine treats localhost/... as a registry host (breaks pre/online), so return
# the short tag there; Docker Desktop (Windows/macOS) needs localhost/ to avoid
# docker.io/library mis-resolution via registry mirrors.
# Prints the chosen ref on the last line for callers.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

tag_suffix="24.04-node24.22.3"
short_image="${INNOSCALE_BASE_IMAGE:-innoscale-base:${tag_suffix}}"
# Allow BASE_IMAGE to override when it is already a short/local name.
if [[ -n "${BASE_IMAGE:-}" && "$BASE_IMAGE" != localhost/* && "$BASE_IMAGE" != */* ]]; then
  short_image="$BASE_IMAGE"
fi
remote_image="${INNOSCALE_BASE_REMOTE:-ccr.ccs.tencentyun.com/innoscale/innoscale-base:${tag_suffix}}"
# If the operator already pointed BASE_IMAGE / INNOSCALE_BASE_IMAGE at CCR, pull that.
if [[ "${INNOSCALE_BASE_IMAGE:-}" == ccr.ccs.tencentyun.com/* ]]; then
  remote_image="$INNOSCALE_BASE_IMAGE"
  short_image="innoscale-base:${tag_suffix}"
fi
if [[ "${BASE_IMAGE:-}" == ccr.ccs.tencentyun.com/* ]]; then
  remote_image="$BASE_IMAGE"
  short_image="innoscale-base:${tag_suffix}"
fi
short_image="${short_image#localhost/}"
desktop_alias="localhost/${short_image}"
case "$(uname -s)" in
  Linux) build_ref="$short_image" ;;
  *) build_ref="$desktop_alias" ;;
esac

have_image() {
  docker image inspect "$1" >/dev/null 2>&1
}

publish_local_alias() {
  local source="$1"
  if [[ "$source" != "$short_image" ]]; then
    docker tag "$source" "$short_image"
  fi
  docker tag "$source" "$desktop_alias" >/dev/null 2>&1 || true
  echo "==> base image ready: $build_ref"
  echo "$build_ref"
}

try_ccr_login() {
  local login="$root/scripts/docker-ccr-login.sh"
  [[ -x "$login" || -f "$login" ]] || return 0
  bash "$login" || true
}

if have_image "$short_image"; then
  publish_local_alias "$short_image"
  exit 0
fi

if have_image "$desktop_alias"; then
  publish_local_alias "$desktop_alias"
  exit 0
fi

if have_image "$remote_image"; then
  echo "==> tagging local from $remote_image"
  publish_local_alias "$remote_image"
  exit 0
fi

echo "==> base image missing locally; trying CCR pull: $remote_image"
try_ccr_login
if docker pull "$remote_image"; then
  publish_local_alias "$remote_image"
  exit 0
fi

echo "==> CCR pull failed; building $short_image from Dockerfile.base" >&2
INNOSCALE_BASE_IMAGE="$short_image" bash "$root/scripts/docker-build-base.sh"
publish_local_alias "$short_image"
