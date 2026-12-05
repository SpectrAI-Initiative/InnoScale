#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

tag="${INNOSCALE_DEPS_IMAGE:-innoscale-deps:24.04-node24.22.3}"
if ! docker image inspect "$tag" >/dev/null 2>&1 || [[ "${FORCE_DEPS_REBUILD:-}" == "1" ]]; then
  bash "$root/scripts/docker-build-deps.sh"
fi

cmd="${*:-npx tsc --noEmit && npm run lint && npm test}"
echo "==> docker check via $tag"
echo "    $cmd"

docker run --rm \
  -v "$root:/src:ro" \
  -w /app \
  -e NEXT_TELEMETRY_DISABLED=1 \
  "$tag" \
  "$cmd"
