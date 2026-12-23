#!/usr/bin/env bash
# What the entrypoint does to the workspace, in the four states a demo machine actually produces:
# a fresh writable mount, the same container restarted, seeding switched off, and a read-only mount.
# The seeding block is ours (v2.4.3-bio6 added the `.skills` link to it), so its failure paths are
# worth holding still: a workspace that cannot take the files must cost a warning, never the server.
#
#   bash test/seed.sh [image]
set -uo pipefail
image="${1:-innoscale-opencode-runtime:v2.4.3-bio10}"
docker="${DOCKER:-sudo -n docker}"
fail=0
ok()  { echo "ok   $*"; }
bad() { echo "FAIL $*"; fail=$((fail + 1)); }

scratch="$(mktemp -d)"
names=()
cleanup() {
  for n in "${names[@]:-}"; do [ -n "$n" ] && $docker rm -f "$n" >/dev/null 2>&1; done
  chmod -R u+w "$scratch" 2>/dev/null
  rm -rf "$scratch"
}
trap cleanup EXIT

# No published port and no host network: this runs beside the other suites, and nothing here talks to
# the server from outside the container. The Relay is a dead address on purpose -- the entrypoint only
# requires the variables, and nothing below sends the model anything.
start() {  # start <name> <workspace-mount> [extra env…]
  local name="$1" mount="$2"; shift 2
  names+=("$name")
  $docker rm -f "$name" >/dev/null 2>&1
  $docker run -d --name "$name" \
    -e OPENCODE_SERVER_PASSWORD=seed-test \
    -e INNOSCALE_RELAY_BASE_URL=http://127.0.0.1:9/v1 \
    -e INNOSCALE_RELAY_API_KEY=seed-test-key \
    -e INNOSCALE_RELAY_MODEL=seed-test-model \
    "$@" -v "$mount" "$image" >/dev/null 2>&1
}

wait_count() {  # wait_count <name> <pattern> <n> -- until the log holds the pattern n times
  local name="$1" pattern="$2" want="$3" i=0
  while [ "$i" -lt 60 ]; do
    [ "$($docker logs "$name" 2>&1 | grep -c "$pattern")" -ge "$want" ] && return 0
    sleep 1; i=$((i + 1))
  done
  return 1
}

wait_for() {  # wait_for <name> <pattern> -- the entrypoint's last line, or its refusal
  local name="$1" pattern="$2" i=0
  while [ "$i" -lt 60 ]; do
    $docker logs "$name" 2>&1 | grep -q "$pattern" && return 0
    $docker ps -a --filter "name=$name" --format '{{.Status}}' | grep -q '^Exited' && return 1
    sleep 1; i=$((i + 1))
  done
  return 1
}

# 1. A fresh writable workspace: the two harness files and the skills link, named in the start line.
ws="$scratch/fresh"; mkdir -p "$ws"; chmod 777 "$ws"
start bio-seed-fresh "$ws:/workspace"
if wait_for bio-seed-fresh "server listening"; then
  line="$($docker logs bio-seed-fresh 2>&1 | grep -o 'seeded [^ ]* in the workspace' | head -1)"
  [ "$line" = "seeded bio_tools.py,deepseek_search_mcp.py,.skills in the workspace" ] \
    && ok "a fresh workspace is seeded, and the start line says what went in" \
    || bad "the start line says '${line:-nothing}'"
  [ -f "$ws/bio_tools.py" ] && [ -f "$ws/deepseek_search_mcp.py" ] && [ -L "$ws/.skills" ] \
    && [ "$(readlink "$ws/.skills")" = /opt/innoscale/skills ] \
    && ok ".skills is a link to /opt/innoscale/skills, beside the two harness files" \
    || bad "the workspace holds [$(ls -A "$ws" | tr '\n' ' ')]"
else
  bad "the container did not come up on a fresh workspace"
fi

# 2. The same container restarted: seeding is skip-if-exists, so nothing is copied twice and the
#    link is left alone. A demo that restarts a container must not find a second copy of anything.
before="$(ls -A "$ws" | sort | tr '\n' ' ')"
$docker restart bio-seed-fresh >/dev/null 2>&1
if wait_count bio-seed-fresh "server listening" 2; then
  after="$(ls -A "$ws" | sort | tr '\n' ' ')"
  starts="$($docker logs bio-seed-fresh 2>&1 | grep -c 'innoscale-opencode: pin')"
  if [ "$before" = "$after" ] && [ "$starts" -ge 2 ] \
     && [ "$($docker logs bio-seed-fresh 2>&1 | grep -c 'seeded ')" = 1 ]; then
    ok "a restart seeds nothing again and leaves the workspace as it was"
  else
    bad "after a restart: [$after] (was [$before]), $starts start lines"
  fi
else
  bad "the container did not come up again after a restart"
fi

# 3. Seeding switched off: the workspace is left exactly as the demo left it.
wsoff="$scratch/off"; mkdir -p "$wsoff"; chmod 777 "$wsoff"
start bio-seed-off "$wsoff:/workspace" -e INNOSCALE_BIO_SEED=off
if wait_for bio-seed-off "server listening"; then
  [ -z "$(ls -A "$wsoff")" ] && [ "$($docker logs bio-seed-off 2>&1 | grep -c 'seeded ')" = 0 ] \
    && ok "INNOSCALE_BIO_SEED=off puts nothing in the workspace" \
    || bad "INNOSCALE_BIO_SEED=off still left [$(ls -A "$wsoff" | tr '\n' ' ')]"
else
  bad "the container did not come up with INNOSCALE_BIO_SEED=off"
fi

# 4. A read-only workspace mounted by accident: the pin refuses to start and says how to fix it.
#    This is the pin's own guard, and it runs before any of the seeding above.
wsro="$scratch/ro"; mkdir -p "$wsro"; chmod 777 "$wsro"
start bio-seed-ro "$wsro:/workspace:ro"
if wait_count bio-seed-ro "is not writable by uid 1000" 1; then
  ok "a read-only workspace stops the container with a message that names the fix"
else
  bad "a read-only workspace did not produce the pin's refusal: $($docker logs bio-seed-ro 2>&1 | tail -1)"
fi

# 5. A read-only workspace on purpose: three warnings, and the server still comes up. The third is
#    the one this image added, and the model can still reach the skills by absolute path.
start bio-seed-roook "$wsro:/workspace:ro" -e INNOSCALE_WORKSPACE_READ_ONLY=1
if wait_for bio-seed-roook "server listening"; then
  warnings="$($docker logs bio-seed-roook 2>&1 | grep -c 'innoscale-opencode: warning: could not')"
  linked="$($docker logs bio-seed-roook 2>&1 | grep -c 'could not link /opt/innoscale/skills')"
  [ "$warnings" = 3 ] && [ "$linked" = 1 ] \
    && ok "a deliberately read-only workspace costs three warnings, not the server" \
    || bad "$warnings warnings ($linked about .skills), expected 3 (1)"
else
  bad "the container did not come up with INNOSCALE_WORKSPACE_READ_ONLY=1"
fi

echo
[ "$fail" -eq 0 ] && echo "the workspace seeding behaves in all four states" || echo "$fail check(s) failed"
exit "$fail"
