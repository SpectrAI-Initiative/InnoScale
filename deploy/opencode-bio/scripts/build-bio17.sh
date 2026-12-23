#!/usr/bin/env bash
# Thin cross-platform wrapper around build-bio-image.py.
# Usage:
#   bash deploy/opencode-bio/scripts/build-bio17.sh [--mode bio17|full] [--tag ...] [--bio-tag ...] [--dry-run]
# Optional environment override:
#   DOCKER_BIN="sudo -n docker" bash deploy/opencode-bio/scripts/build-bio17.sh --dry-run
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

python_bin=""
for cand in python3 python; do
  if command -v "$cand" >/dev/null 2>&1 \
    && "$cand" -c 'import sys; assert sys.version_info >= (3, 10)' >/dev/null 2>&1; then
    python_bin="$cand"
    break
  fi
done
[ -n "$python_bin" ] || { echo "ERROR: Python 3.10+ (python3 or python) not found on PATH" >&2; exit 1; }

args=()
if [ -n "${DOCKER_BIN:-}" ]; then
  args+=(--docker-bin "$DOCKER_BIN")
fi

exec "$python_bin" "$script_dir/build-bio-image.py" "${args[@]}" "$@"
