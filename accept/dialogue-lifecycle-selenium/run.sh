#!/usr/bin/env bash
# Dialogue lifecycle Selenium acceptance against local Daily stack.
# Spec: docs/acceptance/对话生命周期验收.md §3
set -euo pipefail
cd "$(dirname "$0")"

if [[ ! -x .venv/bin/python ]]; then
  python3 -m venv .venv
  .venv/bin/python -m pip install --upgrade pip
  .venv/bin/python -m pip install -r requirements.txt
fi

export ACCEPT_BASE_URL="${ACCEPT_BASE_URL:-http://127.0.0.1:3000}"
export ACCEPT_HEADLESS="${ACCEPT_HEADLESS:-1}"
export ACCEPT_BROWSER="${ACCEPT_BROWSER:-chrome}"

MARKER="${1:-}"
ARGS=(-m pytest)
if [[ -n "$MARKER" ]]; then
  ARGS+=(-m "$MARKER")
fi
ARGS+=(--html=reports/report.html --self-contained-html -q)

echo "ACCEPT_BASE_URL=$ACCEPT_BASE_URL HEADLESS=$ACCEPT_HEADLESS BROWSER=$ACCEPT_BROWSER"
exec .venv/bin/python "${ARGS[@]}"
