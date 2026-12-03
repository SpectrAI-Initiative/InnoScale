#!/usr/bin/env bash
# Smoke test for the OpenCode runtime: proves the control plane can talk to a
# real OpenCode 2.1.4 before any cloud dependency is involved.
#
# No MySQL, Keycloak or COS. Reads DEEPSEEK_API_KEY from .env.smoke (git-ignored)
# and never prints it. Every raw sample is kept under .runtime/smoke/ so code can
# be corrected against what the runtime really sends.
#
# Usage:
#   scripts/opencode-smoke.sh              # gates 0-3 in order; stops at the first failure
#   scripts/opencode-smoke.sh 2            # rerun one gate (needs an earlier full run)
#   scripts/opencode-smoke.sh cleanup      # remove the smoke stack and its images
#   scripts/opencode-smoke.sh recheck      # gate 2's assertions on the saved samples; needs no Docker
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

project="innoscale-smoke"
state="$root/.runtime/smoke"          # git-ignored; survives between runs
work="$state/work"                    # bind-mount sources for the sidecar
env_smoke="$root/.env.smoke"
port=4096
relay_port=18787
base="http://127.0.0.1:${port}"
relay="http://127.0.0.1:${relay_port}"
compose=(docker compose -p "$project" -f "$state/compose.yml")
image="innoscale-smoke-opencode:2.1.4"

pass=0
fail=0
step=0
gate="${1:-all}"

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok()   { step=$((step + 1)); pass=$((pass + 1)); printf '  \033[32m✔\033[0m %s\n' "$*"; }
bad()  { step=$((step + 1)); fail=$((fail + 1)); printf '  \033[31m✘ %s\033[0m\n' "$*"; }
info() { printf '    %s\n' "$*"; }

# check DESCRIPTION -- command... : pass when the command exits 0. A failure is
# counted, not fatal: the rest of the gate still runs and gate_done reports.
check() {
  local desc="$1"; shift
  if "$@" > "$state/last.out" 2>&1; then ok "$desc"
  else bad "$desc"; tail -n 12 "$state/last.out" | sed 's/^/      /'; fi
}

gate_done() {
  if [[ $fail -gt 0 ]]; then
    say "Gate $1 FAILED ($fail of $step checks)"
    info "Samples: $state   Logs: ${compose[*]} logs --tail 80 opencode"
    info "Rerun this gate with: scripts/opencode-smoke.sh $1   Remove everything: scripts/opencode-smoke.sh cleanup"
    exit 1
  fi
  say "Gate $1 passed ($step checks)"
  step=0
}

cleanup() {
  say "Removing the smoke stack"
  [[ -f "$state/compose.yml" ]] && "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  docker image rm "$image" >/dev/null 2>&1 || true
  info "done"
}
if [[ "$gate" == "cleanup" ]]; then cleanup; exit 0; fi

# ── small helpers ───────────────────────────────────────────────────────────
# Basic auth for OpenCode: the username is fixed upstream.
auth() { printf 'opencode:%s' "$(cat "$state/password")" | base64 | tr -d '\n'; }

# oc METHOD PATH [curl args...]
oc() {
  curl -sS --max-time 120 -X "$1" "$base$2" -H "Authorization: Basic $(auth)" "${@:3}"
}

# oc_dir DIRECTORY METHOD PATH [curl args...] : scoped with x-opencode-directory.
oc_dir() {
  curl -sS --max-time 120 -X "$2" "$base$3" -H "Authorization: Basic $(auth)" -H "x-opencode-directory: $1" "${@:4}"
}

# jq-less JSON reader: jget FILE 'path.to.field' (arrays by index; "-" for the last).
jget() {
  node -e '
    const fs = require("fs");
    let v = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const key of process.argv[2].split(".")) {
      if (v === null || v === undefined) break;
      v = key === "-" ? v[v.length - 1] : v[key];
    }
    if (v === undefined || v === null) process.exit(1);
    process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
  ' "$1" "$2"
}

# assistant_text FILE : concatenated text of the last assistant message.
assistant_text() {
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const m = v.data.filter((x) => x.type === "assistant").pop();
    if (!m) process.exit(1);
    process.stdout.write(m.content.filter((c) => c.type === "text").map((c) => c.text || "").join(""));
  ' "$1"
}

wait_http() {
  local url="$1" tries="${2:-60}"
  for ((i = 0; i < tries; i++)); do curl -sS -o /dev/null --max-time 3 "$url" 2>/dev/null && return 0; sleep 1; done
  return 1
}

# wait_idle SESSION_ID [tries] : until the runtime no longer reports the session running.
wait_idle() {
  local sid="$1" tries="${2:-60}" active
  for ((i = 0; i < tries; i++)); do
    active="$(oc GET /api/session/active)"
    [[ "$active" != *"\"$sid\""* ]] && return 0
    sleep 2
  done
  return 1
}

# session_events FILE SESSION_ID -> stdout : the lines of a captured global
# feed that mention one session. Lines that do not (server.connected,
# shell.exited) are left out.
session_events() { grep -F "\"sessionID\":\"$2\"" "$1" 2>/dev/null || true; }

# wait_feed FILE : until a captured global feed has its opening
# server.connected, so no event of the prompt sent next is missed (no replay).
wait_feed() {
  for ((i = 0; i < 40; i++)); do grep -q 'server.connected' "$1" 2>/dev/null && return 0; sleep 0.5; done
  return 1
}

# types_in FILE : how often each event type occurs, one indented line each.
types_in() { { grep -o '"type":"[^"]*"' "$1" 2>/dev/null | sort | uniq -c | sort -rn | sed 's/^/      /'; } || true; }

# gate2_checks TURN FEED LOG : what the control plane relies on in the wire
# format, asserted on captured streams: the turn's events, the raw global feed
# and the per-session log. Takes files, so `recheck` can rerun it on samples.
gate2_checks() {
  local turn="$1" feed="$2" log="$3"

  check "the run ended with session.execution.succeeded" grep -q 'session\.execution\.succeeded' "$turn"
  check "durable events carry durable.seq" grep -q '"seq":' "$turn"
  check "every session.* event carries data.sessionID" bash -c "! grep '\"type\":\"session\.' '$feed' | grep -v '\"sessionID\":\"'"
  check "text started and ended" bash -c "grep -q 'session.text.started' '$turn' && grep -q 'session.text.ended' '$turn'"
  check "tool.called and tool.success" bash -c "grep -q 'session.tool.called' '$turn' && grep -q 'session.tool.success' '$turn'"
  check "tool success content is an array" grep -q '"content":\[' "$turn"
  check "ordinal is a number" grep -q '"ordinal":[0-9]' "$turn"
  check "deltas are on the feed and carry no durable block" bash -c "grep -q 'session\.text\.delta' '$turn' && ! grep 'session\.text\.delta' '$turn' | grep -q '\"durable\"'"
  check "global feed starts with server.connected" bash -c "head -c 400 '$feed' | grep -q 'server.connected'"

  # What the per-session log does under `opencode serve` on 2.1.4: one
  # log.synced line and nothing else, because upstream keeps event persistence
  # off outside its own cloud. A different outcome on another build means the
  # log-based parts of the control plane should be looked at again.
  if grep -q '"type":"log.synced"' "$log" && ! grep -q '"type":"session\.' "$log"; then
    ok "per-session log on serve carries only log.synced (known upstream limit: nothing to replay or follow)"
  elif grep -q '"type":"session\.' "$log"; then
    info "NOTE: the per-session log replayed events on this build; upstream persistence seems to be on"
  else
    bad "per-session log has neither log.synced nor events"
  fi
}

new_session() { # DIRECTORY -> prints the session id
  oc_dir "$1" POST /api/session -H 'content-type: application/json' \
    -d '{"agent":"build","model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"}}' > "$state/session.tmp"
  jget "$state/session.tmp" data.id
}

# smoke_env NAME [default] : one value from .env.smoke.
smoke_env() {
  local v
  v="$(sed -n "s/^$1=\\(.*\\)\$/\\1/p" "$env_smoke" | head -1 | tr -d '\r')"
  printf '%s' "${v:-${2:-}}"
}

# relay_pid : pid of the relay this script started; empty while none runs.
relay_pid=""

# stop_relay : stop the relay this script started, if any. Also the EXIT trap,
# so no relay outlives the script. A pid file cannot do that on Windows: a
# later shell cannot signal a process that an earlier one started.
stop_relay() {
  [[ -n "$relay_pid" ]] || return 0
  kill "$relay_pid" 2>/dev/null || true
  wait "$relay_pid" 2>/dev/null || true
  relay_pid=""
}
trap stop_relay EXIT
trap 'exit 130' INT TERM

# start_relay : run apps/api on the host with only the relay configured, as a
# child of this script.
# DEEPSEEK_BASE_URL / RELAY_MODEL_MAP in .env.smoke choose the upstream and the
# model-name rewriting; unset means the app's default (TokenHub) and no rewriting.
start_relay() {
  if curl -sS -o /dev/null --max-time 2 "$relay/health" 2>/dev/null; then
    # Otherwise this relay would fail on the busy port and the checks below
    # would quietly be answered by whatever is already listening.
    say "Something already answers on $relay; it would mask this relay. Stop it first, then rerun."
    info "Windows:   netstat -ano | grep LISTENING | grep :$relay_port   then   taskkill /PID <pid> /F"
    info "Linux/mac: lsof -i :$relay_port   then   kill <pid>"
    exit 1
  fi
  RELAY_KEY="$relay_key" \
    DEEPSEEK_API_KEY="$(smoke_env DEEPSEEK_API_KEY)" \
    DEEPSEEK_BASE_URL="$(smoke_env DEEPSEEK_BASE_URL)" \
    RELAY_MODEL_MAP="$(smoke_env RELAY_MODEL_MAP)" \
    PORT=$relay_port HOST=127.0.0.1 node apps/api/dist/index.js > "$state/relay.log" 2>&1 < /dev/null &
  relay_pid=$!
}

# ensure_relay : make sure the relay of this script is answering; start it when
# none is. Anything else on the port is rejected by start_relay.
ensure_relay() {
  [[ -n "$relay_pid" ]] && curl -sS -o /dev/null --max-time 2 "$relay/health" 2>/dev/null && return 0
  say "Starting the model relay"
  start_relay
  wait_http "$relay/health" 20 || { say "relay did not start"; tail -n 12 "$state/relay.log"; exit 1; }
}

mkdir -p "$state" "$work/research" "$work/other"

run_gate() { [[ "$gate" == "all" || "$gate" == "$1" ]]; }
needs_stack() { [[ -f "$state/compose.yml" ]] || { say "Gate $1 needs the stack: run scripts/opencode-smoke.sh first"; exit 1; }; }

# recheck : gate 2's assertions on the samples of the previous run. Needs no
# Docker, so the checks can be corrected against real events in between runs.
if [[ "$gate" == "recheck" ]]; then
  say "Rechecking the saved samples in $state"
  [[ -s "$state/g2-global.sse" && -s "$state/g2-log.sse" ]] || { say "No samples yet: run scripts/opencode-smoke.sh 2 first"; exit 1; }
  sid="$(head -1 "$state/g1-session-id" 2>/dev/null | tr -d '\r\n')"
  session_events "$state/g2-global.sse" "$sid" > "$state/g2-turn.sse"
  info "session $sid: $(grep -c '^data:' "$state/g2-turn.sse") of $(grep -c '^data:' "$state/g2-global.sse") events on the saved feed"
  gate2_checks "$state/g2-turn.sse" "$state/g2-global.sse" "$state/g2-log.sse"
  printf '\n\033[1mRecheck finished: %s passed, %s failed.\033[0m\n' "$pass" "$fail"
  if [[ $fail -eq 0 ]]; then exit 0; else exit 1; fi
fi

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 0 — preflight"
# ═══════════════════════════════════════════════════════════════════════════
if run_gate 0; then
  check "Docker daemon is running" docker info --format '{{.ServerVersion}}'
  check "Docker Compose v2 is available" docker compose version
  if [[ -f "$env_smoke" ]] && grep -q '^DEEPSEEK_API_KEY=.\+' "$env_smoke"; then ok ".env.smoke has DEEPSEEK_API_KEY"
  else bad ".env.smoke is missing or has no DEEPSEEK_API_KEY (create it in the repo root: DEEPSEEK_API_KEY=...)"; fi
  check "apps/api is built (dist/index.js)" test -f apps/api/dist/index.js
  gate_done 0
  gate=all   # gate 0 always continues into gate 1
fi

# ── secrets: read once, kept in the ignored state dir so later gates can rerun ──
if [[ ! -s "$state/password" ]]; then
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$state/password"
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$state/relay-key"
  chmod 600 "$state/password" "$state/relay-key"
fi
relay_key="$(cat "$state/relay-key")"

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 1 — OpenCode alone: start, auth, provider, relay, real turn"
# ═══════════════════════════════════════════════════════════════════════════
if run_gate 1; then
  if [[ ! -f "$env_smoke" ]]; then say "Missing $env_smoke"; exit 1; fi
  say "building the runtime image (pulls ghcr.io/anomalyco/opencode:2.1.4)"
  if docker build -q -t "$image" \
      --build-arg OPENCODE_IMAGE="${OPENCODE_IMAGE:-ghcr.io/anomalyco/opencode:2.1.4}" \
      -f deploy/opencode/Dockerfile deploy/opencode > "$state/build.out" 2>&1; then ok "runtime image built"
  else
    bad "runtime image build (pull)"; tail -n 15 "$state/build.out" | sed 's/^/      /'
    info "On a network error: start the proxy, or set OPENCODE_IMAGE=<mirror>/opencode:2.1.4"
    exit 1
  fi

  # Only the sidecar, published on localhost so curl can reach it. The relay
  # runs on the host and is reached through host.docker.internal.
  cat > "$state/compose.yml" <<EOF
services:
  opencode:
    image: $image
    command: ["serve", "--hostname", "0.0.0.0", "--port", "4096"]
    environment:
      OPENCODE_PASSWORD: "$(cat "$state/password")"
      INNOSCALE_RELAY_KEY: "$relay_key"
      INNOSCALE_RELAY_BASE_URL: "http://host.docker.internal:${relay_port}/relay/v1"
      OPENCODE_CONFIG: /etc/opencode/opencode.json
    ports:
      - "127.0.0.1:${port}:4096"
    extra_hosts:
      - "host.docker.internal:host-gateway"
    volumes:
      - $work/research:/research
      - $work/other:/other
      - $root/deploy/opencode/opencode.json:/etc/opencode/opencode.json:ro
    restart: unless-stopped
EOF
  "${compose[@]}" up -d > "$state/up.out" 2>&1 || { bad "compose up"; tail -n 15 "$state/up.out"; exit 1; }

  say "starting the model relay on the host (needs no database)"
  start_relay
  if wait_http "$relay/health" 20; then ok "relay is up on $relay"
  else bad "relay did not start"; tail -n 15 "$state/relay.log" | sed 's/^/      /'; fi

  if wait_http "$base/api/session/active" 90; then ok "opencode serve is listening on $port"
  else bad "opencode did not start"; "${compose[@]}" logs --tail 40 opencode | sed 's/^/      /'; exit 1; fi

  code="$(curl -s -o /dev/null -w '%{http_code}' "$base/api/session/active")"
  [[ "$code" == "401" ]] && ok "without the password: 401" || bad "without the password: expected 401, got $code"
  code="$(curl -s -o /dev/null -w '%{http_code}' -u "opencode:$(cat "$state/password")" "$base/api/session/active")"
  [[ "$code" == "200" ]] && ok "with the password: 200" || bad "with the password: expected 200, got $code"

  oc GET /api/config > "$state/g1-config.json"
  check "GET /api/config succeeds" test -s "$state/g1-config.json"
  if grep -q '"innoscale"' "$state/g1-config.json"; then ok "the config was read: it lists the innoscale provider"
  else bad "config has no innoscale provider"; head -c 700 "$state/g1-config.json" | sed 's/^/      /'; info ""; fi

  oc GET /api/model > "$state/g1-models.json"
  if grep -q '"deepseek-v4.1-flash"' "$state/g1-models.json"; then ok "model list has deepseek-v4.1-flash"
  else bad "model list has no deepseek-v4.1-flash (provider block not accepted?)"; head -c 900 "$state/g1-models.json" | sed 's/^/      /'; info ""; fi

  say "calling the model through the relay, the way the sidecar does"
  code="$(curl -s -o "$state/g1-relay.json" -w '%{http_code}' --max-time 90 \
    -X POST "$relay/relay/v1/chat/completions" \
    -H "Authorization: Bearer $relay_key" -H 'content-type: application/json' \
    -d '{"model":"deepseek-v4.1-flash","stream":false,"messages":[{"role":"user","content":"Reply with exactly: relay-ok"}]}')"
  if [[ "$code" == "200" ]] && grep -q 'relay-ok' "$state/g1-relay.json"; then ok "relay reaches DeepSeek and the answer comes back"
  else bad "relay call (HTTP $code)"; head -c 500 "$state/g1-relay.json" | sed 's/^/      /'; info ""; fi

  say "one real turn on OpenCode"
  sid="$(new_session /research)"
  [[ -n "$sid" ]] && ok "session created: $sid" || bad "session create"
  echo "$sid" > "$state/g1-session-id"
  oc_dir /research POST "/api/session/$sid/prompt" -H 'content-type: application/json' \
    -d '{"text":"Reply with exactly the word: smoke-ok","delivery":"queue"}' > "$state/g1-prompt.json"
  info "prompt accepted: $(head -c 160 "$state/g1-prompt.json")"
  if wait_idle "$sid" 60; then ok "the turn finished (session is idle)"
  else bad "the turn did not finish within 120s"; "${compose[@]}" logs --tail 40 opencode | sed 's/^/      /'; fi
  oc_dir /research GET "/api/session/$sid/message?order=desc&limit=5" > "$state/g1-messages.json"
  got="$(assistant_text "$state/g1-messages.json" || true)"
  [[ "$got" == *"smoke-ok"* ]] && ok "assistant replied with the model's answer: \"$got\"" || { bad "assistant reply"; head -c 900 "$state/g1-messages.json" | sed 's/^/      /'; }
  gate_done 1
fi

sid="$(cat "$state/g1-session-id" 2>/dev/null || true)"
# Gates 2 and 3 run real turns through the sidecar; make sure the relay answers.
if run_gate 2 || run_gate 3; then needs_stack 2; ensure_relay; fi

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 2 — the real event stream"
# ═══════════════════════════════════════════════════════════════════════════
if run_gate 2; then
  needs_stack 2
  [[ -n "$sid" ]] || { say "Gate 2 needs the session from gate 1"; exit 1; }

  # `GET /api/event` is the global live feed: every event, durable and
  # ephemeral, of every session, with no replay. It runs in the background for
  # the whole gate and is what the turn is read from.
  curl -sS -N --max-time 200 "$base/api/event" -u "opencode:$(cat "$state/password")" > "$state/g2-global.sse" 2>/dev/null &
  feed_pid=$!
  # The per-session log is captured only to record what it does on `serve`.
  curl -sS -N --max-time 180 "$base/api/experimental/session/$sid/log?after=0&follow=true" \
    -u "opencode:$(cat "$state/password")" -H 'x-opencode-directory: /research' > "$state/g2-log.sse" 2>/dev/null &
  log_pid=$!
  wait_feed "$state/g2-global.sse" || info "NOTE: no server.connected yet; the first events may be missing"

  # One turn with a tool call.
  oc_dir /research POST "/api/session/$sid/prompt" -H 'content-type: application/json' \
    -d '{"text":"Run the shell command `ls -la` in the current directory and tell me what you see. End your answer with the words: tools-done","delivery":"queue"}' > /dev/null

  for ((i = 0; i < 90; i++)); do
    session_events "$state/g2-global.sse" "$sid" > "$state/g2-turn.sse"
    grep -q -E 'session\.execution\.(succeeded|failed)' "$state/g2-turn.sse" && break
    sleep 2
  done
  # Let events that trail the terminal one arrive before the feed is cut.
  sleep 2
  kill $feed_pid 2>/dev/null || true; wait $feed_pid 2>/dev/null || true
  kill $log_pid 2>/dev/null || true; wait $log_pid 2>/dev/null || true
  session_events "$state/g2-global.sse" "$sid" > "$state/g2-turn.sse"

  info "event types of this session on the global feed:"; types_in "$state/g2-turn.sse"
  info "event types on the per-session log:"; types_in "$state/g2-log.sse"

  gate2_checks "$state/g2-turn.sse" "$state/g2-global.sse" "$state/g2-log.sse"
  gate_done 2
fi

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 3 — the two remaining assumptions, interrupt, scoping"
# ═══════════════════════════════════════════════════════════════════════════
if run_gate 3; then
  needs_stack 3
  [[ -n "$sid" ]] || { say "Gate 3 needs the session from gate 1"; exit 1; }

  say "asking the model to question the user (the question tool is denied)"
  oc_dir /research POST "/api/session/$sid/prompt" -H 'content-type: application/json' \
    -d '{"text":"Use the question tool to ask me what my favourite colour is. Do not answer for me.","delivery":"queue"}' > /dev/null
  form_seen=false
  for ((i = 0; i < 45; i++)); do
    if oc_dir /research GET "/api/session/$sid/form" | grep -q '"frm_'; then form_seen=true; break; fi
    active="$(oc GET /api/session/active)"
    [[ "$active" != *"\"$sid\""* ]] && break
    sleep 2
  done
  if [[ "$form_seen" == "false" ]]; then ok "no form was created"
  else
    bad "a form was created although question is denied"
    fid="$(oc_dir /research GET "/api/session/$sid/form" | jget /dev/stdin 'data.0.id' || true)"
    [[ -n "$fid" ]] && info "cancel replied: $(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$base/api/session/$sid/form/$fid?message=smoke" -u "opencode:$(cat "$state/password")" -H 'x-opencode-directory: /research')"
  fi
  oc_dir /research GET "/api/session/$sid/message?order=desc&limit=3" > "$state/g3-question.json"

  say "importing a session built the way toImportMessages() builds it"
  probe="$(new_session /research)"
  project_id="$(jget "$state/session.tmp" data.projectID)"
  oc_dir /research DELETE "/api/session/$probe" > /dev/null
  now="$(date +%s000)"
  hex="$(printf '%012x' "$now")"
  rnd() { head -c 14 /dev/urandom | od -An -tx1 | tr -d ' \n' | cut -c1-14 | tr '0-9a-f' 'a-p'; }
  import_id="ses_$(rnd)$(rnd)"
  cat > "$state/g3-import-payload.json" <<EOF
{"info":{"id":"$import_id","projectID":"$project_id","agent":"build",
  "model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"},
  "cost":0,"tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},
  "time":{"created":$now,"updated":$now},"location":{"directory":"/research"}},
 "messages":[
  {"id":"msg_${hex}$(rnd)","type":"user","text":"My favourite number is 41.","time":{"created":$now}},
  {"id":"msg_${hex}$(rnd)","type":"assistant","agent":"build","model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"},"content":[{"type":"text","text":"Noted: 41."}],"time":{"created":$now}}
 ]}
EOF
  code="$(curl -s -o "$state/g3-import.json" -w '%{http_code}' -X POST "$base/api/experimental/session/import" \
    -u "opencode:$(cat "$state/password")" -H 'x-opencode-directory: /research' -H 'content-type: application/json' \
    --data-binary "@$state/g3-import-payload.json")"
  if [[ "$code" == "200" ]] && grep -q "$import_id" "$state/g3-import.json"; then ok "session/import accepted the payload"
  else bad "session/import (HTTP $code)"; head -c 700 "$state/g3-import.json" | sed 's/^/      /'; info ""; fi

  say "checking that the imported history is used"
  oc_dir /research POST "/api/session/$import_id/prompt" -H 'content-type: application/json' \
    -d '{"text":"What number did I just tell you? Reply with only the number.","delivery":"queue"}' > /dev/null
  wait_idle "$import_id" 60 || bad "the turn on the imported session did not finish"
  oc_dir /research GET "/api/session/$import_id/message?order=desc&limit=3" > "$state/g3-import-messages.json"
  reply="$(assistant_text "$state/g3-import-messages.json" || true)"
  [[ "$reply" == *"41"* ]] && ok "imported history is used (model answered: \"$reply\")" || { bad "imported history not used"; head -c 700 "$state/g3-import-messages.json" | sed 's/^/      /'; }

  say "interrupting a running turn"
  long_id="$(new_session /research)"
  # The interruption event is read from the global feed, which has no replay,
  # so the feed is connected before the prompt is sent.
  curl -sS -N --max-time 120 "$base/api/event" -u "opencode:$(cat "$state/password")" > "$state/g3-interrupt.sse" 2>/dev/null &
  int_pid=$!
  wait_feed "$state/g3-interrupt.sse" || info "NOTE: no server.connected yet; the first events may be missing"
  oc_dir /research POST "/api/session/$long_id/prompt" -H 'content-type: application/json' \
    -d '{"text":"Write a 3000-word essay about the history of the Roman Empire, one paragraph at a time.","delivery":"queue"}' > /dev/null
  sleep 6
  intr="$(oc_dir /research POST "/api/session/$long_id/interrupt")"
  info "interrupt replied: $intr"
  sleep 3
  kill $int_pid 2>/dev/null || true; wait $int_pid 2>/dev/null || true
  session_events "$state/g3-interrupt.sse" "$long_id" > "$state/g3-interrupt-turn.sse"
  check "interrupt reports interrupted=true" grep -q '"interrupted":true' <<< "$intr"
  check "session.execution.interrupted was recorded" grep -q 'session\.execution\.interrupted' "$state/g3-interrupt-turn.sse"

  say "checking directory scoping"
  code="$(curl -s -o "$state/g3-scope.json" -w '%{http_code}' "$base/api/session/$sid" -u "opencode:$(cat "$state/password")" -H 'x-opencode-directory: /other')"
  if [[ "$code" == "404" ]]; then ok "another directory cannot see the session (404)"
  else info "NOTE: another directory got HTTP $code for the session — upstream does not hide sessions by directory"; fi
  gate_done 3
fi

printf '\n\033[1mSmoke finished: %s passed, %s failed. Samples in %s\033[0m\n' "$pass" "$fail" "$state"
info "The OpenCode stack is left running; the relay is stopped. Remove the stack with: scripts/opencode-smoke.sh cleanup"
[[ $fail -eq 0 ]]
