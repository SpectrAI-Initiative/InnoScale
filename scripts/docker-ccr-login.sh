#!/usr/bin/env bash
# Login to Tencent CCR personal edition for innoscale/* private repos.
# Credential order:
#   1) CCR_USERNAME + CCR_PASSWORD env
#   2) Desktop CCR-Login.csv (Username,Password[,Registry]) — Windows Desktop or ~/Desktop
#   3) INNOSCALE_CCR_LOGIN_CSV path override
set -euo pipefail

registry="${CCR_REGISTRY:-ccr.ccs.tencentyun.com}"
user="${CCR_USERNAME:-}"
pass="${CCR_PASSWORD:-}"

resolve_csv() {
  if [[ -n "${INNOSCALE_CCR_LOGIN_CSV:-}" ]]; then
    echo "$INNOSCALE_CCR_LOGIN_CSV"
    return
  fi
  local candidates=(
    "${HOME}/Desktop/CCR-Login.csv"
    "${USERPROFILE:-}/Desktop/CCR-Login.csv"
    "/mnt/c/Users/"*/Desktop/CCR-Login.csv
  )
  local p
  for p in "${candidates[@]}"; do
    # shellcheck disable=SC2086
    for expanded in $p; do
      if [[ -f "$expanded" ]]; then
        echo "$expanded"
        return
      fi
    done
  done
  return 1
}

if [[ -z "$user" || -z "$pass" ]]; then
  csv_path="$(resolve_csv)" || {
    echo "CCR login missing. Set CCR_USERNAME/CCR_PASSWORD or create Desktop/CCR-Login.csv" >&2
    exit 1
  }
  # CSV: Username,Password,Registry
  IFS=',' read -r _hdr_u _hdr_p _hdr_r <"$csv_path"
  IFS=',' read -r user pass maybe_registry < <(tail -n +2 "$csv_path" | head -n 1)
  user="${user//$'\r'/}"
  pass="${pass//$'\r'/}"
  maybe_registry="${maybe_registry//$'\r'/}"
  if [[ -n "${maybe_registry:-}" ]]; then
    registry="$maybe_registry"
  fi
fi

if [[ -z "$user" || -z "$pass" ]]; then
  echo "CCR Username/Password empty after resolving credentials" >&2
  exit 1
fi

echo "==> docker login $registry as $user"
printf '%s' "$pass" | docker login "$registry" --username "$user" --password-stdin
echo "[ok] logged in to $registry"
