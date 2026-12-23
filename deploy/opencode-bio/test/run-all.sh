#!/usr/bin/env bash
# Offline scripted-relay behavioral test runner (legacy bio12-bio14 suite).
#
# Primary bio17+ delivery gate:
#   python3 deploy/opencode-bio/scripts/verify-image.py <image>
#
# Usage:
#   bash deploy/opencode-bio/test/run-all.sh [image]
# Optional:
#   DOCKER="sudo -n docker" bash deploy/opencode-bio/test/run-all.sh <image>
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${1:-innoscale-opencode-runtime:v2.4.3-bio17}"
docker_cmd="${DOCKER:-docker}"
read -r -a docker_arr <<< "$docker_cmd"
failed=0

run() {
  local name="$1"; shift
  echo
  echo "######## $name"
  if "$@"; then
    echo "######## $name: passed"
  else
    echo "######## $name: FAILED"
    failed=$((failed + 1))
  fi
}

"${docker_arr[@]}" image inspect "$image" >/dev/null 2>&1 || {
  echo "test: image not found locally: $image" >&2
  exit 1
}

# Clean up stale containers from prior runs (each suite binds a local port).
stale_ids="$("${docker_arr[@]}" ps -aq --filter "name=bio-" 2>/dev/null || true)"
if [ -n "$stale_ids" ]; then
  # shellcheck disable=SC2086
  "${docker_arr[@]}" rm -f $stale_ids >/dev/null 2>&1 || true
fi

DOCKER="$docker_cmd" run "the image itself"             bash "$here/image.sh" "$image"
DOCKER="$docker_cmd" run "the bio software"             bash "$here/software.sh" "$image"
run "the bio tools, really run" "${docker_arr[@]}" run --rm -i --user 1000:1000 --entrypoint /bin/sh "$image" -s < "$here/tools.sh"
DOCKER="$docker_cmd" run "the agent loop"               node "$here/agent.mjs" "$image"
DOCKER="$docker_cmd" run "what the model is offered"    node "$here/offer.mjs" "$image"
DOCKER="$docker_cmd" run "the reasoning-effort knob"    node "$here/effort.mjs" "$image"
DOCKER="$docker_cmd" run "the budget, to the end"       node "$here/budget.mjs" "$image"
DOCKER="$docker_cmd" run "the budget at its own 64"     node "$here/budget64.mjs" "$image"
DOCKER="$docker_cmd" run "seq-options"                  node "$here/seq.mjs" "$image"
DOCKER="$docker_cmd" run "the options, one at a time"   node "$here/seq-progress.mjs" "$image"
DOCKER="$docker_cmd" run "the audit's return path"      node "$here/verifier.mjs" "$image"
DOCKER="$docker_cmd" run "the workspace seeding"        bash "$here/seed.sh" "$image"
DOCKER="$docker_cmd" run "the config the model sees"    node "$here/config-tamper.mjs" "$image"
DOCKER="$docker_cmd" run "which search, and the prompt" node "$here/search-mode.mjs" "$image"
DOCKER="$docker_cmd" run "no answer key in reach"       node "$here/case-keys.mjs" "$image"

echo
if [ "$failed" -eq 0 ]; then
  echo "all suites passed"
else
  echo "$failed suite(s) failed"
fi
exit "$failed"
