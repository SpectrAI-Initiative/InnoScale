#!/usr/bin/env bash
# Push a local bio runtime image to Tencent Cloud CCR using an ephemeral Docker
# config directory (never runs `docker login`, never modifies ~/.docker/config.json).
# Recommended cross-platform primary tool: `scripts/push-ccr.py` (for pulling private
# CCR base images, use `scripts/pull-ccr.py`).
#
# Usage:
#   CCR_USER=<account-id> CCR_PASS=<password> \
#     bash deploy/opencode-bio/scripts/push.sh [local-tag] [remote-tag]
#
# Optional environment variables:
#   DOCKER       Docker CLI command (default: docker; e.g. "sudo -n docker")
#   MAX_RETRIES  Number of push attempts on transient CCR EOF/502 (default: 5)
set -euo pipefail

local_tag="${1:-innoscale-opencode-runtime:v2.4.3-bio17}"
remote_tag="${2:-ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17}"
docker_cmd="${DOCKER:-docker}"
max_retries="${MAX_RETRIES:-5}"
registry="${remote_tag%%/*}"
PIN_BINARY_SHA256="7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109"

: "${CCR_USER:?set CCR_USER to the registry account id}"
: "${CCR_PASS:?set CCR_PASS to the registry password}"

case "$remote_tag" in
  *@*)
    echo "push: remote tag must specify :tag, not @digest (got: $remote_tag)" >&2
    exit 1
    ;;
  *:v2.4.3)
    echo "push: refusing to overwrite the delivered :v2.4.3 pin; choose a new tag" >&2
    exit 1
    ;;
  *:*) ;;
  *)
    echo "push: remote tag must include an explicit :tag (got: $remote_tag)" >&2
    exit 1
    ;;
esac

tmpcfg="$(mktemp -d)"
push_log="$tmpcfg/push.log"
chmod 700 "$tmpcfg"
cleanup() {
  rm -rf "$tmpcfg"
}
trap cleanup EXIT

# ccr.ccs.tencentyun.com rejects scopeless `docker login` with:
#   401 unauthorized: no scope specify
# Writing an ephemeral config.json and passing `--config "$tmpcfg"` directly on the
# Docker CLI works both for plain `docker` and for `DOCKER="sudo -n docker"` (where
# `sudo` strips `DOCKER_CONFIG` by default) without touching ~/.docker/config.json.
auth_b64="$(printf '%s:%s' "$CCR_USER" "$CCR_PASS" | base64 | tr -d '\r\n')"
umask 077
printf '{"auths":{"%s":{"auth":"%s"}}}\n' "$registry" "$auth_b64" > "$tmpcfg/config.json"
unset auth_b64

# Split docker_cmd cleanly into an array (supports e.g. DOCKER="sudo -n docker").
read -r -a docker_arr <<< "$docker_cmd"

echo "== verifying local image exists: $local_tag"
"${docker_arr[@]}" image inspect "$local_tag" >/dev/null

echo "== tagging $local_tag -> $remote_tag"
"${docker_arr[@]}" --config "$tmpcfg" tag "$local_tag" "$remote_tag"

echo "== pushing $remote_tag (up to $max_retries attempts)"
pushed=0
delay=5
for attempt in $(seq 1 "$max_retries"); do
  echo "   attempt ${attempt}/${max_retries}..."
  if "${docker_arr[@]}" --config "$tmpcfg" push "$remote_tag" 2>&1 | tee "$push_log"; then
    pushed=1
    break
  fi
  if [ "$attempt" -lt "$max_retries" ]; then
    echo "   push attempt $attempt failed (possible transient CCR EOF/502); retrying in ${delay}s..." >&2
    sleep "$delay"
    delay=$((delay * 2))
    if [ "$delay" -gt 60 ]; then delay=60; fi
  fi
done

if [ "$pushed" -ne 1 ]; then
  echo "push: failed after $max_retries attempts" >&2
  exit 1
fi

digest="$(sed -n 's/.*digest:[[:space:]]*\(sha256:[0-9a-f]\{64\}\).*/\1/p' "$push_log" | tail -1 || true)"
if [ -z "$digest" ]; then
  digest="$(grep -o 'sha256:[0-9a-f]\{64\}' "$push_log" | tail -1 || true)"
fi
[ -n "$digest" ] || { echo "push: the push output reported no sha256 digest" >&2; exit 1; }
echo
echo "registry reported digest: $digest"

echo "== pulling back by digest and verifying pinned /usr/local/bin/opencode"
by_digest="${remote_tag%:*}@${digest}"
if [ "$local_tag" != "$remote_tag" ]; then
  "${docker_arr[@]}" --config "$tmpcfg" rmi "$remote_tag" >/dev/null 2>&1 || true
fi
"${docker_arr[@]}" --config "$tmpcfg" pull "$by_digest"

got="$("${docker_arr[@]}" run --rm --entrypoint sha256sum "$by_digest" /usr/local/bin/opencode | awk '{print $1}')"
if [ "$got" = "$PIN_BINARY_SHA256" ]; then
  echo "ok: /usr/local/bin/opencode matches pin sha256 ($PIN_BINARY_SHA256)"
else
  echo "FAIL: pulled image /usr/local/bin/opencode is $got, expected $PIN_BINARY_SHA256" >&2
  exit 1
fi

cat <<EOF

pushed and verified:
  by tag     $remote_tag
  by digest  $by_digest

Tip: use the @sha256 digest in AGS / SANDBOX_RUNTIME_IMAGE to pin an immutable release.
The delivered pin image was not modified:
  ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3
EOF
