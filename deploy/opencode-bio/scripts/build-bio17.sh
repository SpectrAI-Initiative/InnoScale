#!/usr/bin/env bash
# Thin cross-platform wrapper around build-bio-image.py.
# Usage:
#   bash deploy/opencode-bio/scripts/build-bio17.sh [--mode bio17|full] [--tag ...] [--dry-run]
# Optional environment override:
#   DOCKER_BIN="sudo -n docker" bash deploy/opencode-bio/scripts/build-bio17.sh --dry-run
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
args=()
if [ -n "${DOCKER_BIN:-}" ]; then
  args+=(--docker-bin "$DOCKER_BIN")
fi

exec python3 "$script_dir/build-bio-image.py" "${args[@]}" "$@"
