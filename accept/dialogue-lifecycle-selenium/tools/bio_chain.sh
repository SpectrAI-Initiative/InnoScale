#!/bin/bash
# Run every showcase case the cases directory holds, one after another.
#
#   BIO_CASES_DIR=~/bio15-cases ./bio_chain.sh ~/bio15-run
#
# The case list comes from `bio_showcase_http.py cases`, not from this file: a new
# runtime image replaces the cases wholesale (v2.4.3-bio15 swapped four for ten), and
# a hardcoded list means hand-editing the runner for every image.
#
# Serial on purpose. Two concurrent runs of one account share a sandbox workspace
# (the mount is per workspace, not per session -- apps/api/src/deps.ts), so the second
# `setup` archives the files the first one is still solving against. Parallel lanes
# need one workspace each, which the runner cannot pick yet.
set -u

OUT=${1:-$HOME/bio-run}
TOOLS=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$OUT"

mapfile -t CASES < <(python3 "$TOOLS/bio_showcase_http.py" cases)
if [ ${#CASES[@]} -eq 0 ]; then
  echo "no cases under BIO_CASES_DIR=${BIO_CASES_DIR:-<default>}" >&2
  exit 1
fi
echo "===== ${#CASES[@]} cases: ${CASES[*]} ====="

for c in "${CASES[@]}"; do
  echo "===== $c setup $(date -Is) ====="
  timeout "${BIO_SETUP_KILL_S:-400}" python3 "$TOOLS/bio_showcase_http.py" setup "$c" > "$OUT/$c.setup.json" 2>&1
  echo "setup exit=$?"
  echo "===== $c case $(date -Is) ====="
  timeout "${BIO_CASE_KILL_S:-4100}" python3 "$TOOLS/bio_showcase_http.py" case "$c" > "$OUT/$c.case.json" 2>&1
  echo "case exit=$?"
done
echo "===== ALL DONE $(date -Is) ====="
