#!/usr/bin/env bash
# Smoke test for the OpenCode runtime: proves the control plane can talk to a
# real OpenCode 2.4.3 before any cloud dependency is involved.
#
# No MySQL, Keycloak or COS. Reads DEEPSEEK_API_KEY from .env.smoke (git-ignored)
# and never prints it. Every raw sample is kept under .runtime/smoke/ so code can
# be corrected against what the runtime really sends.
#
# Usage:
#   scripts/opencode-smoke.sh              # gates 0-5 in order; stops at the first failure
#   scripts/opencode-smoke.sh 2            # rerun one gate (needs an earlier full run)
#   scripts/opencode-smoke.sh cleanup      # remove the smoke stack and its images
#   scripts/opencode-smoke.sh recheck      # gate 2's assertions on the saved samples; needs no Docker
#   scripts/opencode-smoke.sh browser      # the run for a browser (the runbook's gate 6): stack, control plane,
#                                         # frontend; waits until Ctrl-C
#
# The control plane runs on the host from apps/api/dist-smoke (built by
# `npm run build:smoke`): the real app with in-memory users, workspaces and
# bindings, so gate 4 exercises the real cookie and binding checks, and gate 5
# the routes the frontend calls and the requests the official App makes first.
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
gateway="$relay/api/opencode"         # OpenCode's /api/x is $gateway/api/x
web_port=5173
probe_pin=2.4.3                       # the probe page is published under the pin the runtime runs
compose=(docker compose -p "$project" -f "$state/compose.yml")
image="innoscale-smoke-opencode:2.4.3"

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

# probe_dir : where the frontend loads the official App of the runtime's pin
# from (ignored by git). The browser run installs the probe page there.
probe_dir="$root/apps/web/public/opencode-app/$probe_pin"
probe_made_dir=false

# remove_probe : take the probe page out again, if this machine's run put it
# there. Anything else found beside it is left alone.
remove_probe() {
  [[ -f "$state/probe-installed" ]] || return 0
  rm -f "$probe_dir/app.js" "$probe_dir/manifest.json" "$state/probe-installed"
  $probe_made_dir && rmdir "$probe_dir" 2>/dev/null || true
}

# ensure_secrets : the runtime password, the relay key, the fixture users' session
# tokens and the secret their signatures are made with. Random per machine, kept
# in the ignored state dir so reruns and single gates use the same values.
ensure_secrets() {
  mkdir -p "$state"
  if [[ ! -s "$state/password" ]]; then
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$state/password"
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$state/relay-key"
    chmod 600 "$state/password" "$state/relay-key"
  fi
  relay_key="$(cat "$state/relay-key")"
  if [[ ! -s "$state/alice-token" ]]; then
    for name in auth-secret alice-token bob-token; do
      head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$state/$name"
    done
    chmod 600 "$state"/*-token "$state/auth-secret"
  fi
}

cleanup() {
  say "Removing the smoke stack"
  remove_probe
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

# assistant_text FILE : the text of every assistant message, concatenated. A
# turn with a tool call has two assistant messages, one per step; the list is
# newest first, so "the last one" would be the tool step, which has no text.
assistant_text() {
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const text = (m) => (m.content ?? []).filter((c) => c.type === "text").map((c) => c.text || "").join("");
    process.stdout.write(v.data.filter((x) => x.type === "assistant").map(text).join(""));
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

# sig TOKEN : the session signature cookie, signed the way the app signs it.
sig() {
  printf '%s' "$1" | node -e '
    const crypto = require("crypto");
    let token = "";
    process.stdin.on("data", (chunk) => (token += chunk)).on("end", () => {
      process.stdout.write(crypto.createHmac("sha256", process.argv[1]).update(token).digest("base64url"));
    });
  ' "$(cat "$state/auth-secret")"
}

# cookie_for USER : the Cookie header of a fixture user (alice or bob).
cookie_for() {
  local token
  token="$(cat "$state/$1-token")"
  printf 'INNOSCALE_session=%s; INNOSCALE_session_sig=%s' "$token" "$(sig "$token")"
}

# gw COOKIE METHOD PATH [curl args...] : OpenCode's own route through the
# Gateway, for the product session $product. PATH is the route as OpenCode
# spells it, /api included: /api/info, /api/session/<id>/message.
gw() {
  curl -sS --max-time 120 -X "$2" "$gateway$3" -H "Cookie: $1" -H "x-innoscale-session: $product" "${@:4}"
}

# api COOKIE METHOD PATH [curl args...] : the binding routes.
api() {
  curl -sS --max-time 30 -X "$2" "$relay/api/agent-runtime$3" -H "Cookie: $1" "${@:4}"
}

# code_of URL [curl args...] : the status code of one request; the body is dropped.
code_of() {
  local url="$1"; shift
  curl -sS --max-time 30 -o /dev/null -w '%{http_code}' "$url" "$@"
}

# ends_of FILE SESSION_ID : how many runs of the session have ended on a
# captured feed.
ends_of() {
  session_events "$1" "$2" | grep -c -E 'session\.execution\.(succeeded|failed|interrupted)' || true
}

# wait_end_after FILE SESSION_ID N : until more than N runs of the session have
# ended on the feed, so a second run is not mistaken for the first. Fails after
# four minutes.
wait_end_after() {
  for ((i = 0; i < 120; i++)); do
    [[ "$(ends_of "$1" "$2")" -gt "$3" ]] && return 0
    sleep 2
  done
  return 1
}

# shell_calls FILE SESSION_ID : how many shell commands the model has called
# for the session on a captured feed.
shell_calls() {
  session_events "$1" "$2" | grep '"type":"session.tool.called"' | grep -c '"input":{"command":' || true
}

# ask_shell_permission COOKIE SESSION_HEADER SESSION_ID FEED PERM_FILE MARK :
# the permission request the runtime raises for one shell command, reported
# through permission_id (empty when there is none), permission_base (the runs
# of the session that had ended when the last turn began) and
# permission_prompt_code (the first prompt's HTTP status). The model does not
# always run the command it is asked for — on 2026-12-05 it listed its tools
# and answered that there is no shell tool — so a turn in which it tried
# nothing is asked again, more directly, up to three times. A turn in which a
# command was called without a request is not repeated: that would be the
# runtime's failure, and it is reported as such. Never fails itself.
ask_shell_permission() {
  local cookie="$1" header="$2" sid="$3" feed="$4" perm="$5" mark="$6"
  local text="Run the shell command \`ls -la\` in the current directory and tell me what you see. End your answer with the words: $mark"
  local firm="Call your bash tool with the command \`ls -la\` now; that call is the whole task. Do not list your tools and do not say what you cannot do; call the tool first, then tell me what it printed and end your answer with the words: $mark"
  local attempt i code per base calls outcome=""
  permission_id=""; permission_base=0; permission_prompt_code=""
  for ((attempt = 1; attempt <= 3; attempt++)); do
    [[ $outcome == "declined" ]] && info "the model did not try the shell command in turn $((attempt - 1)); asking again, more directly"
    [[ $attempt -gt 1 ]] && text="$firm"
    outcome=""
    base="$(ends_of "$feed" "$sid")"
    permission_base="$base"
    calls="$(shell_calls "$feed" "$sid")"
    code="$(code_of "$gateway/api/session/$sid/prompt" -X POST -H "Cookie: $cookie" -H "x-innoscale-session: $header" \
      -H 'content-type: application/json' -d '{"text":"'"$text"'","delivery":"queue"}')"
    [[ $attempt -eq 1 ]] && permission_prompt_code="$code"
    for ((i = 0; i < 60; i++)); do
      curl -sS --max-time 30 "$gateway/api/session/$sid/permission" -H "Cookie: $cookie" -H "x-innoscale-session: $header" > "$perm"
      per="$(jget "$perm" 'data.0.id' || true)"
      [[ -n "$per" ]] && { permission_id="$per"; return 0; }
      if [[ "$(ends_of "$feed" "$sid")" -gt "$base" ]]; then
        if [[ "$(shell_calls "$feed" "$sid")" -gt "$calls" ]]; then
          bad "a shell command was called and no permission was asked"
          return 0
        fi
        outcome="declined"
        break
      fi
      sleep 2
    done
  done
  if [[ $outcome == "declined" ]]; then
    bad "no permission was asked for the shell command in $((attempt - 1)) turns: the model tried no command"
  else
    bad "no permission was asked for the shell command and the turn did not end within 120s"
  fi
}

# binding_ids : the runtime session ids recorded on $product, as a JSON array.
binding_ids() {
  api "$(cookie_for alice)" GET "/sessions/$product" > "$state/g4-binding.json"
  jget "$state/g4-binding.json" opencodeSessionIds
}

# same_json FILE FILE : exit 0 when two JSON files hold the same value. The
# order of object keys does not count.
same_json() {
  node -e '
    const fs = require("fs");
    const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
    const sort = (v) =>
      Array.isArray(v) ? v.map(sort)
      : v !== null && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
      : v;
    const canon = (file) => JSON.stringify(sort(read(file)));
    process.exit(canon(process.argv[1]) === canon(process.argv[2]) ? 0 : 1);
  ' "$1" "$2"
}

# fixture_answer PATH [PRODUCT_SESSION [OPENCODE_SESSION]] -> stdout : one
# answer of apps/api/src/testing/fixtures/agent-runtime.json, the file the
# frontend's tests read too. PATH is dotted: `config`, `cold`, `ready`,
# `refusals.forbidden.body`. The two ids are replaced when given.
fixture_answer() {
  node -e '
    const value = process.argv[1].split(".").reduce((node, key) => node[key], require("./apps/api/src/testing/fixtures/agent-runtime.json"));
    if (process.argv[2] && value && typeof value === "object") {
      if ("productSessionId" in value) value.productSessionId = process.argv[2];
      if (process.argv[3] && "opencodeSessionId" in value) value.opencodeSessionId = process.argv[3];
    }
    process.stdout.write(JSON.stringify(value));
  ' "$@"
}

# runtime_ids -> the ids of the sessions the runtime lists, sorted, one a line.
# Newest first upstream, so a session created in between shows in the
# difference even when the page is cut.
runtime_ids() {
  oc GET "/api/session?limit=100" > "$state/runtime-sessions.json"
  node -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const list = Array.isArray(v) ? v : (v.data ?? []);
    process.stdout.write(list.map((s) => s.id).sort().join("\n"));
  ' "$state/runtime-sessions.json"
}

# runtime_call COOKIE METHOD URL [curl args...] -> the status; the body lands
# in g5-answer.json. An empty COOKIE sends none. Used for the routes the
# frontend calls (the runtime of one product session), which sit beside the
# Next app's workspace routes, so `api` does not reach them.
runtime_call() {
  local cookie="$1"; shift
  local headers=()
  [[ -n "$cookie" ]] && headers=(-H "Cookie: $cookie")
  curl -sS --max-time 30 -o "$state/g5-answer.json" -w '%{http_code}' -X "$1" "$2" "${headers[@]}" "${@:3}"
}

# The sidecar reaches the host control plane as host.docker.internal. Docker
# Desktop forwards that to the host's loopback; on a Linux engine it is the
# bridge gateway, so a server bound to 127.0.0.1 refuses the sidecar. The relay
# still requires RELAY_KEY on every call.
if [[ "$(uname -s)" == "Linux" ]]; then relay_host="${SMOKE_RELAY_HOST:-0.0.0.0}"; else relay_host="${SMOKE_RELAY_HOST:-127.0.0.1}"; fi

# build_runtime_image : pull the pinned upstream image through our thin Dockerfile.
# The context is the repository root, like docker-compose.yml's opencode service
# (the Dockerfile copies deploy/opencode/opencode.json by its repository path).
# Non-zero when it failed; the output is in $state/build.out.
build_runtime_image() {
  docker build -q -t "$image" \
      --build-arg OPENCODE_IMAGE="${OPENCODE_IMAGE:-ghcr.io/anomalyco/opencode:2.4.3}" \
      -f deploy/opencode/Dockerfile . > "$state/build.out" 2>&1
}

# write_compose : the smoke stack, only the sidecar, published on localhost so
# curl can reach it. The relay runs on the host and is reached through
# host.docker.internal.
write_compose() {
  mkdir -p "$work/research" "$work/other"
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
}

# relay_pid / vite_pid : pids of the processes this script started; empty while none runs.
relay_pid=""
vite_pid=""

# stop_relay : stop the relay this script started, if any. Also the EXIT trap,
# so no relay outlives the script. A pid file cannot do that on Windows: a
# later shell cannot signal a process that an earlier one started.
stop_relay() {
  [[ -n "$relay_pid" ]] || return 0
  kill "$relay_pid" 2>/dev/null || true
  wait "$relay_pid" 2>/dev/null || true
  relay_pid=""
}
# stop_vite : stop the frontend's dev server this script started, if any.
stop_vite() {
  [[ -n "$vite_pid" ]] || return 0
  kill "$vite_pid" 2>/dev/null || true
  wait "$vite_pid" 2>/dev/null || true
  vite_pid=""
}

# stop_run : the EXIT trap, so nothing this script started outlives it.
stop_run() {
  stop_vite
  stop_relay
  remove_probe
}
trap stop_run EXIT
trap 'exit 130' INT TERM

# start_relay : run the control plane on the host as a child of this script,
# from a fresh smoke bundle. It serves the model relay, the binding routes and
# the Gateway, with two fixture users (alice owns /research, bob owns /other)
# and three product sessions, all in memory.
# DEEPSEEK_BASE_URL / RELAY_MODEL_MAP in .env.smoke choose the upstream and the
# model-name rewriting; unset means the app's default (TokenHub) and no rewriting.
# OPENCODE_FORCE_DENY is set for the smoke, so gate 4 can see the forced rule.
start_relay() {
  if curl -sS -o /dev/null --max-time 2 "$relay/health" 2>/dev/null; then
    # Otherwise this control plane would fail on the busy port and the checks
    # below would be quietly answered by whatever is already listening.
    say "Something already answers on $relay; it would mask this control plane. Stop it first, then rerun."
    info "Windows:   netstat -ano | grep LISTENING | grep :$relay_port   then   taskkill /PID <pid> /F"
    info "Linux/mac: lsof -i :$relay_port   then   kill <pid>"
    exit 1
  fi
  npm --prefix apps/api run build:smoke > "$state/smoke-build.out" 2>&1 \
    || { say "The smoke bundle did not build"; tail -n 20 "$state/smoke-build.out"; exit 1; }
  AUTH_MODE=local \
    AUTH_SECRET="$(cat "$state/auth-secret")" \
    RELAY_KEY="$relay_key" \
    DEEPSEEK_API_KEY="$(smoke_env DEEPSEEK_API_KEY)" \
    DEEPSEEK_BASE_URL="$(smoke_env DEEPSEEK_BASE_URL)" \
    RELAY_MODEL_MAP="$(smoke_env RELAY_MODEL_MAP)" \
    PORT=$relay_port HOST="$relay_host" \
    OPENCODE_BASE_URL="$base" \
    OPENCODE_PASSWORD="$(cat "$state/password")" \
    OPENCODE_FORCE_DENY=webfetch \
    SMOKE_AUTH_SECRET="$(cat "$state/auth-secret")" \
    SMOKE_ALICE_TOKEN="$(cat "$state/alice-token")" \
    SMOKE_BOB_TOKEN="$(cat "$state/bob-token")" \
    node apps/api/dist-smoke/main.js > "$state/relay.log" 2>&1 < /dev/null &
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

# ── the browser run ──────────────────────────────────────────────────────────
# install_probe : copy the probe page (apps/api/src/smoke/probe-app) to where the
# frontend loads the official App from. It stands in for that build and speaks
# OpenCode 2.4.3 through the Gateway the way the App has to.
install_probe() {
  local source="$root/apps/api/src/smoke/probe-app"
  if [[ -d "$probe_dir" && -n "$(ls -A "$probe_dir")" ]]; then
    say "Something is already in apps/web/public/opencode-app/$probe_pin; the probe page would be mixed with it. Move it away first."
    exit 1
  fi
  [[ -d "$probe_dir" ]] || { mkdir -p "$probe_dir"; probe_made_dir=true; }
  cp "$source/manifest.json" "$source/app.js" "$probe_dir/"
  touch "$state/probe-installed"
}

# start_vite : the frontend's dev server, its /api proxied to this control
# plane. Started through node directly, for the same reason as the relay.
start_vite() {
  WEB_API_PROXY_TARGET="$relay" node apps/web/node_modules/vite/bin/vite.js apps/web --host 127.0.0.1 --port "$web_port" \
    > "$state/vite.log" 2>&1 < /dev/null &
  vite_pid=$!
}

# `browser` : the run for a browser, the runbook's gate 6 (walked by hand or by
# a browser automation). Starts the stack, the control plane and the frontend's
# dev server, installs the probe page, says where to go, and waits. The
# frontend then runs for real: its own pages, the control plane's cookie checks
# and runtime routes, the Gateway and a real OpenCode; only the official App is
# a stand-in.
if [[ "$gate" == "browser" ]]; then
  [[ -f "$env_smoke" && -n "$(smoke_env DEEPSEEK_API_KEY)" ]] || { say "Missing $env_smoke with DEEPSEEK_API_KEY"; exit 1; }
  docker info --format '{{.ServerVersion}}' > /dev/null 2>&1 || { say "Docker is not running"; exit 1; }
  test -f apps/web/node_modules/vite/bin/vite.js || { say "The frontend's dependencies are not installed: npm --prefix apps/web ci"; exit 1; }

  ensure_secrets
  say "the runtime"
  if docker image inspect "$image" > /dev/null 2>&1; then ok "runtime image already built"
  else
    say "building the runtime image (pulls ghcr.io/anomalyco/opencode:2.4.3)"
    if build_runtime_image; then ok "runtime image built"
    else
      bad "runtime image build (pull)"; tail -n 15 "$state/build.out" | sed 's/^/      /'
      info "On a network error: start the proxy, or set OPENCODE_IMAGE=<mirror>/opencode:2.4.3"
      exit 1
    fi
  fi
  write_compose
  "${compose[@]}" up -d > "$state/up.out" 2>&1 || { bad "compose up"; tail -n 15 "$state/up.out"; exit 1; }

  say "the control plane on the host (in-memory users and bindings, no database)"
  start_relay
  if wait_http "$relay/health" 20; then ok "control plane is up on $relay"
  else bad "the control plane did not start"; tail -n 15 "$state/relay.log" | sed 's/^/      /'; exit 1; fi
  if wait_http "$base/api/session/active" 90; then ok "opencode serve is listening on $port"
  else bad "opencode did not start"; "${compose[@]}" logs --tail 40 opencode | sed 's/^/      /'; exit 1; fi

  say "the frontend"
  install_probe
  ok "probe page installed in apps/web/public/opencode-app/$probe_pin"
  start_vite
  if wait_http "http://127.0.0.1:${web_port}/" 60; then ok "frontend dev server is up on http://127.0.0.1:${web_port}"
  else bad "the frontend did not start"; tail -n 20 "$state/vite.log" | sed 's/^/      /'; exit 1; fi

  say "Ready for the browser"
  info "Open   http://127.0.0.1:${web_port}/workspace/ws-smoke   (signed in as alice by the smoke control plane)"
  info "Walk   docs/ops/开发说明.md, 冒烟, 第 6 关:  cold session, 启动沙箱并继续对话, ready, probe page mounted,"
  info "       ask, streaming reply, allow one permission, answer, interrupt"
  info "Stop   Ctrl-C stops the frontend and the control plane; scripts/opencode-smoke.sh cleanup removes the stack"
  wait "$vite_pid" || true
  say "The frontend stopped"
  tail -n 15 "$state/vite.log" | sed 's/^/      /'
  exit 1
fi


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
  if [[ -f "$env_smoke" ]] && grep -Eq '^DEEPSEEK_API_KEY=.+' "$env_smoke"; then ok ".env.smoke has DEEPSEEK_API_KEY"
  else bad ".env.smoke is missing or has no DEEPSEEK_API_KEY (create it in the repo root: DEEPSEEK_API_KEY=...)"; fi
  check "apps/api is built (dist/index.js)" test -f apps/api/dist/index.js
  check "the control plane's dependencies are installed (tsup for the smoke bundle)" test -f apps/api/node_modules/tsup/package.json
  gate_done 0
  gate=all   # gate 0 always continues into gate 1
fi

# ── secrets: read once, kept in the ignored state dir so later gates can rerun ──
ensure_secrets
product="ses_product1"

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 1 — OpenCode alone: start, auth, provider, relay, real turn"
# ═══════════════════════════════════════════════════════════════════════════
if run_gate 1; then
  if [[ ! -f "$env_smoke" ]]; then say "Missing $env_smoke"; exit 1; fi
  say "building the runtime image (pulls ghcr.io/anomalyco/opencode:2.4.3)"
  if build_runtime_image; then ok "runtime image built"
  else
    bad "runtime image build (pull)"; tail -n 15 "$state/build.out" | sed 's/^/      /'
    info "On a network error: start the proxy, or set OPENCODE_IMAGE=<mirror>/opencode:2.4.3"
    exit 1
  fi

  write_compose
  "${compose[@]}" up -d > "$state/up.out" 2>&1 || { bad "compose up"; tail -n 15 "$state/up.out"; exit 1; }

  say "starting the control plane on the host (in-memory users and bindings, no database)"
  start_relay
  if wait_http "$relay/health" 20; then ok "control plane is up on $relay"
  else bad "the control plane did not start"; tail -n 15 "$state/relay.log" | sed 's/^/      /'; fi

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

  # 2.4.3 loads providers per directory and lazily: ask for the workspace and
  # give it a few seconds.
  for _ in $(seq 1 15); do
    oc GET "/api/model?directory=/research" > "$state/g1-models.json"
    grep -q '"deepseek-v4.1-flash"' "$state/g1-models.json" && break
    sleep 1
  done
  if grep -q '"deepseek-v4.1-flash"' "$state/g1-models.json"; then ok "model list has deepseek-v4.1-flash"
  else bad "model list has no deepseek-v4.1-flash (provider block not accepted?)"; head -c 900 "$state/g1-models.json" | sed 's/^/      /'; info ""; fi
  # Upstream ships a built-in "opencode" provider with free public models at
  # opencode.ai; left on, an agent could call models around the relay and billing.
  if grep -q '"providerID":"opencode"' "$state/g1-models.json"; then bad "the built-in opencode provider is enabled (models outside the relay)"
  else ok "only the relay's provider is enabled (built-in opencode provider off)"; fi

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
  # The queue uses one message ID per record. Exercise the pinned runtime's
  # deduplication contract, without sending a second distinct prompt.
  receipt="msg_$(node -e 'process.stdout.write(crypto.randomUUID().replaceAll("-", ""))')"
  for attempt in 1 2; do
    oc_dir /research POST "/api/session/$sid/prompt" -H 'content-type: application/json' \
      -d "{\"id\":\"$receipt\",\"text\":\"Reply with exactly the word: smoke-ok\",\"delivery\":\"queue\"}" > "$state/g1-prompt.json"
    if [[ "$(jget "$state/g1-prompt.json" data.id)" == "$receipt" ]]; then ok "prompt $attempt uses requested ID"
    else bad "message ID not preserved"; fi
  done
  info "prompt accepted: $(head -c 160 "$state/g1-prompt.json")"
  if wait_idle "$sid" 60; then ok "the turn finished (session is idle)"
  else bad "the turn did not finish within 120s"; "${compose[@]}" logs --tail 40 opencode | sed 's/^/      /'; fi
  oc_dir /research GET "/api/session/$sid/message?order=desc&limit=5" > "$state/g1-messages.json"
  got="$(assistant_text "$state/g1-messages.json" || true)"
  [[ "$got" == *"smoke-ok"* ]] && ok "assistant replied with the model's answer: \"$got\"" || { bad "assistant reply"; head -c 900 "$state/g1-messages.json" | sed 's/^/      /'; }
  oc_dir /research GET "/api/session/$sid/message/$receipt" > "$state/g1-receipt.json"
  if [[ "$(jget "$state/g1-receipt.json" data.id)" == "$receipt" && "$(jget "$state/g1-receipt.json" data.type)" == user ]]; then
    ok "GET by message ID"
  else bad "receipt not found"; fi
  if node -e '
    const data = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).data;
    const users = data.filter(m => m.type === "user");
    if (users.length !== 1 || users[0].id !== process.argv[2]) process.exit(1);
  ' "$state/g1-messages.json" "$receipt"; then ok "one user message after same-ID replay"
  else bad "replayed turn"; fi
  gate_done 1
fi

sid="$(cat "$state/g1-session-id" 2>/dev/null || true)"
# Gates 2 to 5 run real turns through the sidecar; make sure the relay answers.
if run_gate 2 || run_gate 3 || run_gate 4 || run_gate 5; then needs_stack 2; ensure_relay; fi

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
    oc_dir /research GET "/api/session/$sid/form" > "$state/g3-form.json"
    fid="$(jget "$state/g3-form.json" 'data.0.id' || true)"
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

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 4 — the Gateway: cookie, binding, routes, a real turn, a permission"
# ═══════════════════════════════════════════════════════════════════════════
# Requirements gate I1: the Gateway against a real OpenCode, with the prompt
# accepted, events on the stream, and one permission asked and answered.
if run_gate 4; then
  needs_stack 4
  alice="$(cookie_for alice)"
  bob="$(cookie_for bob)"

  say "what the Gateway refuses before anything reaches OpenCode"
  # The session header is checked first: without it the request is not even
  # about a product session. Then the cookies.
  code="$(code_of "$gateway/api/info" -H "x-innoscale-session: $product")"
  [[ "$code" == "401" ]] && ok "without cookies: 401" || bad "without cookies: expected 401, got $code"
  code="$(code_of "$gateway/api/info" -H "Cookie: INNOSCALE_session=$(cat "$state/alice-token"); INNOSCALE_session_sig=forged" -H "x-innoscale-session: $product")"
  [[ "$code" == "401" ]] && ok "a token without its signature: 401" || bad "a forged signature: expected 401, got $code"
  code="$(code_of "$gateway/api/info" -H "Cookie: $alice")"
  [[ "$code" == "400" ]] && ok "without the session header: 400" || bad "without the session header: expected 400, got $code"
  code="$(code_of "$gateway/api/info" -H "Cookie: $alice" -H "x-innoscale-session: ses_unknown")"
  [[ "$code" == "404" ]] && ok "a product session that is not bound: 404" || bad "an unbound product session: expected 404, got $code"

  say "binding the product session"
  code="$(curl -sS --max-time 30 -o "$state/g4-bind.json" -w '%{http_code}' -X POST "$relay/api/agent-runtime/sessions" \
    -H "Cookie: $alice" -H 'content-type: application/json' \
    -d '{"workspaceId":"ws-smoke","productSessionId":"ses_product1"}')"
  [[ "$code" == "201" ]] && ok "POST /api/agent-runtime/sessions: 201" || { bad "binding: expected 201, got $code"; head -c 400 "$state/g4-bind.json" | sed 's/^/      /'; }
  [[ "$(jget "$state/g4-bind.json" gateway.path)" == "/api/opencode" && "$(jget "$state/g4-bind.json" gateway.sessionHeader)" == "x-innoscale-session" ]] \
    && ok "the binding names the gateway path and session header" || bad "the binding does not name the gateway contract"
  [[ "$(jget "$state/g4-bind.json" state)" == "pending" ]] && ok "a fresh binding is pending" || bad "a fresh binding is not pending"
  code="$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X POST "$relay/api/agent-runtime/sessions" \
    -H "Cookie: $alice" -H 'content-type: application/json' \
    -d '{"workspaceId":"ws-smoke","productSessionId":"ses_product1"}')"
  [[ "$code" == "200" ]] && ok "binding again: 200, the same binding" || bad "binding again: expected 200, got $code"
  code="$(curl -sS --max-time 30 -o /dev/null -w '%{http_code}' -X POST "$relay/api/agent-runtime/sessions" \
    -H "Cookie: $bob" -H 'content-type: application/json' \
    -d '{"workspaceId":"ws-smoke","productSessionId":"ses_product1"}')"
  [[ "$code" == "404" ]] && ok "another user's workspace is not visible (404)" || bad "bob binding alice's workspace: expected 404, got $code"

  say "through the Gateway to a real OpenCode"
  code="$(curl -sS --max-time 30 -o "$state/g4-info.json" -w '%{http_code}' "$gateway/api/info" \
    -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  if [[ "$code" == "200" ]] && [[ "$(jget "$state/g4-info.json" version)" == "2.4.3" ]]; then ok "GET /api/info: 200, version 2.4.3, with no password on the browser side"
  else bad "GET /api/info through the Gateway (HTTP $code)"; head -c 400 "$state/g4-info.json" | sed 's/^/      /'; fi
  if grep -q -F "$(cat "$state/password")" "$state/g4-info.json"; then bad "the runtime password leaked into a response"
  else ok "no response carries the runtime password"; fi
  code="$(code_of "$gateway/api/config" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "403" ]] && ok "GET /api/config is refused (403): it returns provider keys" || bad "GET /api/config: expected 403, got $code"
  code="$(code_of "$gateway/%61pi/config" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "403" ]] && ok "an encoded spelling of a refused route is refused too" || bad "GET /%61pi/config: expected 403, got $code"
  code="$(code_of "$gateway/API/CONFIG" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "403" ]] && ok "a differently cased refused route is refused too" || bad "GET /API/CONFIG: expected 403, got $code"
  code="$(code_of "$gateway/api/INFO" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  if [[ "$code" == "200" ]]; then ok "the runtime serves /api/INFO like /api/info (case-insensitive routes, as the policy assumes)"
  else info "NOTE: GET /api/INFO answered $code: this build matches routes with case"; fi

  say "one real turn, read from the event stream the browser would read"
  # The stream is connected first: it has no replay.
  # The capture outlasts up to three permission turns and the interrupt turn.
  curl -sS -N --max-time 900 "$gateway/api/event" -H "Cookie: $alice" -H "x-innoscale-session: $product" > "$state/g4-global.sse" 2>/dev/null &
  feed_pid=$!
  wait_feed "$state/g4-global.sse" || info "NOTE: no server.connected yet; the first events may be missing"
  check "the stream's first frame is server.connected" bash -c "head -c 400 '$state/g4-global.sse' | grep -q 'server.connected'"

  # The browser names /other and asks to approve shell commands; the Gateway
  # keeps the workspace directory and appends the forced rule after the app's.
  code="$(curl -sS --max-time 30 -o "$state/g4-session.json" -w '%{http_code}' -X POST "$gateway/api/session" \
    -H "Cookie: $alice" -H "x-innoscale-session: $product" -H 'content-type: application/json' \
    -d '{"agent":"build","model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"},"location":{"directory":"/other"},"permissions":[{"action":"shell","resource":"*","effect":"ask"}]}')"
  [[ "$code" == "200" ]] && ok "POST /api/session through the Gateway: 200" || { bad "session create through the Gateway: HTTP $code"; head -c 500 "$state/g4-session.json" | sed 's/^/      /'; }
  g4sid="$(jget "$state/g4-session.json" data.id)"
  [[ -n "$g4sid" ]] && ok "session created: $g4sid" || bad "the created session has no id"
  [[ "$(jget "$state/g4-session.json" data.location.directory)" == "/research" ]] \
    && ok "the session lives in the workspace directory, not in /other" || bad "the session is not in the workspace directory"
  if grep -q '"effect":"ask"' "$state/g4-session.json" && grep -q '"action":"webfetch","resource":"\*","effect":"deny"' "$state/g4-session.json"; then
    ok "the app's rule is kept and the forced deny rule follows it"
  else bad "the session's rules are not [app's rules, forced deny]"; head -c 600 "$state/g4-session.json" | sed 's/^/      /'; fi
  ids="$(binding_ids)"
  [[ "$ids" == *"$g4sid"* ]] && ok "the binding records the runtime session ($ids)" || bad "the binding does not record the new session: $ids"

  code="$(code_of "$gateway/api/session/$g4sid/prompt" -X POST -H "Cookie: $alice" -H "x-innoscale-session: $product" \
    -H 'content-type: application/json' -d '{"text":"Reply with exactly the word: gateway-ok","delivery":"queue"}')"
  [[ "$code" == 2* ]] && ok "the prompt was accepted through the Gateway (HTTP $code)" || bad "prompt through the Gateway: HTTP $code"
  if wait_end_after "$state/g4-global.sse" "$g4sid" 0; then ok "the turn's events arrived on the Gateway's stream"
  else bad "the turn did not end on the stream within 240s"; fi
  session_events "$state/g4-global.sse" "$g4sid" > "$state/g4-turn.sse"
  check "session.execution.succeeded came through the Gateway" grep -q 'session\.execution\.succeeded' "$state/g4-turn.sse"
  check "text deltas came through the Gateway" grep -q 'session\.text\.delta' "$state/g4-turn.sse"
  gw "$alice" GET "/api/session/$g4sid/message?order=desc&limit=5" > "$state/g4-messages.json"
  got="$(assistant_text "$state/g4-messages.json" || true)"
  [[ "$got" == *"gateway-ok"* ]] && ok "the assistant's reply came back through the Gateway: \"$got\"" || { bad "assistant reply through the Gateway"; head -c 700 "$state/g4-messages.json" | sed 's/^/      /'; }

  say "a permission request, answered once through the Gateway"
  ask_shell_permission "$alice" "$product" "$g4sid" "$state/g4-global.sse" "$state/g4-permission.json" "tools-done"
  per="$permission_id"; ended="$permission_base"
  [[ -n "$per" ]] && ok "the runtime asked for permission: $per"
  sleep 1
  session_events "$state/g4-global.sse" "$g4sid" > "$state/g4-asked.sse"
  check "permission.asked was on the Gateway's stream" grep -q 'permission\.asked' "$state/g4-asked.sse"
  info "permission request as seen on the stream: $(grep 'permission\.asked' "$state/g4-asked.sse" | head -1 | cut -c1-260)"
  if [[ -n "$per" ]]; then
    code="$(code_of "$gateway/api/session/$g4sid/permission/$per/reply" -X POST -H "Cookie: $alice" -H "x-innoscale-session: $product" \
      -H 'content-type: application/json' -d '{"decision":"once"}')"
    [[ "$code" == "204" ]] && ok "the reply (once) was accepted: 204" || bad "permission reply: expected 204, got $code"
  fi
  if wait_end_after "$state/g4-global.sse" "$g4sid" "$ended"; then ok "the run finished after the reply"
  else bad "the run did not finish within 240s after the permission reply"; fi
  session_events "$state/g4-global.sse" "$g4sid" > "$state/g4-turn2.sse"
  check "the tool ran after the reply (session.tool.success)" grep -q 'session\.tool\.success' "$state/g4-turn2.sse"
  check "permission.replied was recorded" grep -q 'permission\.replied' "$state/g4-turn2.sse"
  info "event types of the session on the Gateway's stream:"; types_in "$state/g4-turn2.sse"

  say "interrupting a running turn through the Gateway"
  curl -sS --max-time 30 -o "$state/g4-long.json" -X POST "$gateway/api/session" \
    -H "Cookie: $alice" -H "x-innoscale-session: $product" -H 'content-type: application/json' -d '{}' > /dev/null
  long_id="$(jget "$state/g4-long.json" data.id)"
  gw "$alice" POST "/api/session/$long_id/prompt" -H 'content-type: application/json' \
    -d '{"text":"Write a 3000-word essay about the history of the Roman Empire, one paragraph at a time.","delivery":"queue"}' > /dev/null
  sleep 6
  intr="$(gw "$alice" POST "/api/session/$long_id/interrupt")"
  sleep 3
  check "interrupt reports interrupted=true" grep -q '"interrupted":true' <<< "$intr"
  session_events "$state/g4-global.sse" "$long_id" > "$state/g4-interrupt.sse"
  check "session.execution.interrupted came through the Gateway" grep -q 'session\.execution\.interrupted' "$state/g4-interrupt.sse"
  kill $feed_pid 2>/dev/null || true; wait $feed_pid 2>/dev/null || true

  say "what stays out of reach"
  foreign="$(new_session /other)"
  code="$(code_of "$gateway/api/session/$foreign" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "404" ]] && ok "a session of another directory is not reachable (404)" || bad "a session in /other through alice's binding: expected 404, got $code"
  code="$(curl -sS --max-time 30 -o "$state/g4-bob-bind.json" -w '%{http_code}' -X POST "$relay/api/agent-runtime/sessions" \
    -H "Cookie: $bob" -H 'content-type: application/json' -d '{"workspaceId":"ws-other","productSessionId":"ses_bob1"}')"
  [[ "$code" == "201" ]] && ok "bob binds his own product session: 201" || bad "bob's binding: expected 201, got $code"
  code="$(curl -sS --max-time 30 -o "$state/g4-bob-session.json" -w '%{http_code}' -X POST "$gateway/api/session" \
    -H "Cookie: $bob" -H "x-innoscale-session: ses_bob1" -H 'content-type: application/json' \
    -d '{"agent":"build","model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"},"location":{"directory":"/research"}}')"
  bob_sid="$(jget "$state/g4-bob-session.json" data.id)"
  [[ "$code" == "200" && "$(jget "$state/g4-bob-session.json" data.location.directory)" == "/other" ]] \
    && ok "bob's session is created in his own directory, /other, although he named /research" || bad "bob's session: HTTP $code"
  code="$(code_of "$gateway/api/session/$g4sid/message" -H "Cookie: $bob" -H "x-innoscale-session: ses_bob1")"
  [[ "$code" == "404" ]] && ok "bob cannot read alice's session through his own binding (404)" || bad "bob reading alice's session: expected 404, got $code"
  code="$(code_of "$gateway/api/session/$bob_sid/message" -H "Cookie: $bob" -H "x-innoscale-session: $product")"
  [[ "$code" == "404" ]] && ok "a binding cannot be used with someone else's product session (404)" || bad "bob on alice's binding: expected 404, got $code"
  # The session of gate 1 was created with the directory header only, which the
  # runtime does not apply to a new session: it lives in /, not in /research.
  code="$(code_of "$gateway/api/session/$sid" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "404" ]] && ok "a session the runtime created outside the workspace directory is not admitted (404)" \
    || bad "the session of gate 1 (in /) was admitted with HTTP $code"
  ids="$(binding_ids)"
  [[ "$ids" != *"$sid"* ]] && ok "and it was not recorded ($ids)" || bad "a session outside the directory was recorded: $ids"
  # One created directly on the runtime, in the binding's directory: the
  # runtime confirms where it lives, so it is admitted and recorded.
  inside="$(oc POST /api/session -H 'content-type: application/json' \
    -d '{"agent":"build","model":{"providerID":"innoscale","id":"deepseek-v4.1-flash"},"location":{"directory":"/research"}}' > "$state/g4-inside.json" && jget "$state/g4-inside.json" data.id)"
  code="$(code_of "$gateway/api/session/$inside/message" -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "200" ]] && ok "a session the runtime already had in the workspace directory is admitted (200)" || bad "a session created in /research was refused: HTTP $code"
  ids="$(binding_ids)"
  [[ "$ids" == *"$inside"* ]] && ok "and it is recorded ($ids)" || bad "the admitted session was not recorded: $ids"
  code="$(code_of "$gateway/api/session/$g4sid" -X PATCH -H "Cookie: $alice" -H "x-innoscale-session: $product" \
    -H 'content-type: application/json' -d '{"permissions":[]}')"
  [[ "$code" == "204" ]] && ok "replacing the rules through the Gateway: 204" || bad "PATCH rules: expected 204, got $code"
  gw "$alice" GET "/api/session/$g4sid" > "$state/g4-after-patch.json"
  if grep -q '"action":"webfetch","resource":"\*","effect":"deny"' "$state/g4-after-patch.json" && ! grep -q '"effect":"ask"' "$state/g4-after-patch.json"; then
    ok "the replaced rules still end with the forced deny"
  else bad "replacing the rules dropped the forced deny"; head -c 600 "$state/g4-after-patch.json" | sed 's/^/      /'; fi
  code="$(code_of "$gateway/api/session/$long_id" -X DELETE -H "Cookie: $alice" -H "x-innoscale-session: $product")"
  [[ "$code" == "204" ]] && ok "deleting a session through the Gateway: 204" || bad "delete: expected 204, got $code"
  ids="$(binding_ids)"
  [[ "$ids" != *"$long_id"* ]] && ok "the deleted session is forgotten ($ids)" || bad "the deleted session is still recorded: $ids"
  gate_done 4
fi

# ═══════════════════════════════════════════════════════════════════════════
say "Gate 5 — the frontend's contract: config, the runtime routes, the App's first requests"
# ═══════════════════════════════════════════════════════════════════════════
# What apps/web asks before it mounts the official App, and what the App then
# asks the Gateway first, every request carrying the session header. The
# answers are compared with apps/api/src/testing/fixtures/agent-runtime.json,
# the file the frontend's own tests read.
if run_gate 5; then
  needs_stack 5
  alice="$(cookie_for alice)"
  bob="$(cookie_for bob)"
  fresh="ses_product2"                       # alice's; in Agent History, never bound by gate 4
  routes="$relay/api/workspaces/ws-smoke/agent-sessions"

  say "the addresses the frontend starts from"
  code="$(runtime_call "$alice" GET "$relay/api/agent-runtime/config")"
  [[ "$code" == "200" ]] && ok "GET /api/agent-runtime/config: 200" || bad "GET /api/agent-runtime/config: expected 200, got $code"
  fixture_answer config > "$state/g5-config.want"
  check "the config is the shared fixture's, field for field" same_json "$state/g5-answer.json" "$state/g5-config.want"
  code="$(runtime_call "" GET "$relay/api/agent-runtime/config")"
  [[ "$code" == "401" ]] && ok "the config without cookies: 401" || bad "the config without cookies: expected 401, got $code"

  say "opening a session starts nothing"
  runtime_ids > "$state/g5-ids-0.txt"
  code="$(runtime_call "$alice" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d '{"intent":"open"}')"
  [[ "$code" == "200" ]] && ok "POST …/runtime { intent: \"open\" }: 200" || bad "open: expected 200, got $code"
  fixture_answer cold "$fresh" > "$state/g5-cold.want"
  check "a session that is not running answers cold, as in the fixture" same_json "$state/g5-answer.json" "$state/g5-cold.want"
  code="$(runtime_call "$alice" GET "$routes/$fresh/runtime")"
  [[ "$code" == "200" ]] && check "GET …/runtime answers the same cold" same_json "$state/g5-answer.json" "$state/g5-cold.want" \
    || bad "GET …/runtime: expected 200, got $code"
  runtime_ids > "$state/g5-ids-1.txt"
  started="$(comm -13 "$state/g5-ids-0.txt" "$state/g5-ids-1.txt" | tr '\n' ' ')"
  [[ -z "$started" ]] && ok "and the runtime has no session it did not have before" || bad "opening a session started something on the runtime: $started"

  say "continuing the session: the control plane asks the runtime for the first session"
  code="$(runtime_call "$alice" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d '{"intent":"continue"}')"
  [[ "$code" == "200" ]] && ok "POST …/runtime { intent: \"continue\" }: 200" || bad "continue: expected 200, got $code"
  cp "$state/g5-answer.json" "$state/g5-ready.json"
  oc_id="$(jget "$state/g5-ready.json" opencodeSessionId || true)"
  [[ -n "$oc_id" ]] && ok "the answer names the runtime session: $oc_id" || bad "the ready answer has no opencodeSessionId"
  # The fixture's ids are examples; the real ones are whatever this run produced.
  fixture_answer ready "$fresh" "$oc_id" > "$state/g5-ready.want"
  check "a running session answers ready, as in the fixture" same_json "$state/g5-ready.json" "$state/g5-ready.want"
  oc_dir /research GET "/api/session/$oc_id" > "$state/g5-oc-session.json"
  [[ "$(jget "$state/g5-oc-session.json" data.location.directory)" == "/research" ]] \
    && ok "on the runtime, the session lives in the workspace directory /research" || bad "the runtime session is not in /research"
  if grep -q '"action":"webfetch","resource":"\*","effect":"deny"' "$state/g5-oc-session.json"; then
    ok "and it carries the forced deny rule, although no browser sent rules"
  else bad "the session the control plane created has no forced deny rule"; fi
  api "$alice" GET "/sessions/$fresh" > "$state/g5-binding.json"
  [[ "$(jget "$state/g5-binding.json" opencodeSessionIds)" == *"$oc_id"* ]] \
    && ok "the binding records the runtime session" || bad "the binding does not record $oc_id"
  runtime_ids > "$state/g5-ids-2.txt"
  started="$(comm -13 "$state/g5-ids-1.txt" "$state/g5-ids-2.txt" | tr '\n' ' ')"
  [[ "$started" == "$oc_id " ]] && ok "exactly one session was started on the runtime" || bad "continue started: '$started' (expected only $oc_id)"
  code="$(runtime_call "$alice" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d '{"intent":"continue"}')"
  [[ "$code" == "200" && "$(jget "$state/g5-answer.json" opencodeSessionId)" == "$oc_id" ]] \
    && ok "continuing again keeps the same runtime session" || bad "a second continue: HTTP $code"
  runtime_ids > "$state/g5-ids-3.txt"
  [[ -z "$(comm -13 "$state/g5-ids-2.txt" "$state/g5-ids-3.txt")" ]] && ok "and starts nothing more" || bad "the second continue started another session"

  say "the official App's first requests, each with the session header, through the Gateway"
  product="$fresh"                         # `gw` names the product session in its header
  # Read from the 2.1.4 sources (packages/client/src/solid/data.ts): the health
  # probe; on server.connected the active sessions; then the workspace's
  # resources, each scoped with location[directory], and the session's documents.
  for route in "/api/info" "/api/session/active" "/api/project" \
                "/api/agent?location[directory]=/research" "/api/command?location[directory]=/research" \
                "/api/model?location[directory]=/research" "/api/provider?location[directory]=/research" \
                "/api/skill?location[directory]=/research" \
                "/api/session/$oc_id" "/api/session/$oc_id/message?order=desc&limit=50" \
                "/api/session/$oc_id/inbox" "/api/session/$oc_id/permission"; do
    code="$(code_of "$gateway$route" -g -H "Cookie: $alice" -H "x-innoscale-session: $fresh")"
    [[ "$code" == "200" ]] && ok "GET $route: 200" || bad "GET $route: expected 200, got $code"
  done
  # Reported, not judged. The session list is what the App's own index reads:
  # upstream's list is not scoped by location[directory], and the Gateway
  # leaves it so (a multi-user item), so the App sees the titles of sessions
  # that are not this binding's. What Settings reads is refused as designed.
  gw "$alice" GET "/api/session?limit=100" > "$state/g5-list.json"
  # No backticks and no apostrophes inside: bash reads the quotes of $(...) first.
  info "$(node -e '
    const fs = require("fs");
    const listed = JSON.parse(fs.readFileSync(process.argv[1], "utf8")).data;
    const mine = new Set(JSON.parse(fs.readFileSync(process.argv[2], "utf8")).opencodeSessionIds);
    const dirs = new Set(listed.map((s) => s.location && s.location.directory));
    const own = listed.filter((s) => mine.has(s.id)).length;
    console.log("the session list of the App, read through the Gateway: " + listed.length + " sessions, " + own + " of this binding, in " + dirs.size + " directories");
  ' "$state/g5-list.json" "$state/g5-binding.json")"
  code="$(code_of "$gateway/api/config/shells" -H "Cookie: $alice" -H "x-innoscale-session: $fresh")"
  info "what Settings reads, GET /api/config/shells, answers $code (the App catches its failure)"

  say "a real turn on the session the control plane created, read from the Gateway's stream"
  curl -sS -N --max-time 900 "$gateway/api/event" -H "Cookie: $alice" -H "x-innoscale-session: $fresh" > "$state/g5-global.sse" 2>/dev/null &
  feed_pid=$!
  wait_feed "$state/g5-global.sse" || info "NOTE: no server.connected yet; the first events may be missing"
  check "the stream's first frame is server.connected" bash -c "head -c 400 '$state/g5-global.sse' | grep -q 'server.connected'"
  # The App has the runtime approve shell commands with a rule on the session.
  code="$(code_of "$gateway/api/session/$oc_id" -X PATCH -H "Cookie: $alice" -H "x-innoscale-session: $fresh" \
    -H 'content-type: application/json' -d '{"permissions":[{"action":"shell","resource":"*","effect":"ask"}]}')"
  [[ "$code" == "204" ]] && ok "the App's rule (shell asks) is set through the Gateway: 204" || bad "PATCH rules: expected 204, got $code"
  gw "$alice" GET "/api/session/$oc_id" > "$state/g5-rules.json"
  if grep -q '"action":"shell","resource":"\*","effect":"ask"' "$state/g5-rules.json" && grep -q '"action":"webfetch","resource":"\*","effect":"deny"' "$state/g5-rules.json"; then
    ok "the session's rules are [shell asks, webfetch denied]"
  else bad "the session's rules are not [app's rule, forced deny]"; head -c 600 "$state/g5-rules.json" | sed 's/^/      /'; fi

  ask_shell_permission "$alice" "$fresh" "$oc_id" "$state/g5-global.sse" "$state/g5-permission.json" "contract-ok"
  code="$permission_prompt_code"
  [[ "$code" == 2* ]] && ok "the prompt was accepted through the Gateway (HTTP $code)" || bad "prompt through the Gateway: HTTP $code"
  per="$permission_id"; ended="$permission_base"
  [[ -n "$per" ]] && ok "the runtime asked for permission: $per"
  sleep 1
  session_events "$state/g5-global.sse" "$oc_id" > "$state/g5-turn.sse"
  check "permission.asked was on the Gateway's stream" grep -q 'permission\.asked' "$state/g5-turn.sse"
  if [[ -n "$per" ]]; then
    code="$(code_of "$gateway/api/session/$oc_id/permission/$per/reply" -X POST -H "Cookie: $alice" -H "x-innoscale-session: $fresh" \
      -H 'content-type: application/json' -d '{"decision":"once"}')"
    [[ "$code" == "204" ]] && ok "the reply (once) was accepted: 204" || bad "permission reply: expected 204, got $code"
  fi
  if wait_end_after "$state/g5-global.sse" "$oc_id" "$ended"; then ok "the run finished after the reply"
  else bad "the run did not finish within 240s after the permission reply"; fi
  session_events "$state/g5-global.sse" "$oc_id" > "$state/g5-turn.sse"
  # The text comes after the tool ran, so it is looked for only now.
  check "the reply's text deltas came through the Gateway" grep -q 'session\.text\.delta' "$state/g5-turn.sse"
  check "the tool ran after the reply (session.tool.success)" grep -q 'session\.tool\.success' "$state/g5-turn.sse"
  check "permission.replied was recorded" grep -q 'permission\.replied' "$state/g5-turn.sse"
  check "the run ended with session.execution.succeeded" grep -q 'session\.execution\.succeeded' "$state/g5-turn.sse"
  gw "$alice" GET "/api/session/$oc_id/message?order=desc&limit=5" > "$state/g5-messages.json"
  got="$(assistant_text "$state/g5-messages.json" || true)"
  [[ "$got" == *"contract-ok"* ]] && ok "the assistant's reply came back through the Gateway: \"$got\"" || { bad "assistant reply through the Gateway"; head -c 700 "$state/g5-messages.json" | sed 's/^/      /'; }

  say "interrupting a running turn through the Gateway"
  gw "$alice" POST "/api/session/$oc_id/prompt" -H 'content-type: application/json' \
    -d '{"text":"Write a 3000-word essay about the history of the Roman Empire, one paragraph at a time.","delivery":"queue"}' > /dev/null
  sleep 6
  intr="$(gw "$alice" POST "/api/session/$oc_id/interrupt")"
  sleep 3
  check "interrupt reports interrupted=true" grep -q '"interrupted":true' <<< "$intr"
  session_events "$state/g5-global.sse" "$oc_id" > "$state/g5-interrupt.sse"
  check "session.execution.interrupted came through the Gateway" grep -q 'session\.execution\.interrupted' "$state/g5-interrupt.sse"
  kill $feed_pid 2>/dev/null || true; wait $feed_pid 2>/dev/null || true

  say "the read the mounted App repeats every 10 seconds"
  code="$(runtime_call "$alice" GET "$routes/$fresh/runtime")"
  [[ "$code" == "200" ]] && check "still ready, with the same runtime session" same_json "$state/g5-answer.json" "$state/g5-ready.want" \
    || bad "GET …/runtime after the turn: expected 200, got $code"

  say "what the runtime routes refuse, and that none of it starts anything"
  code="$(runtime_call "" GET "$routes/$fresh/runtime")"
  [[ "$code" == "401" ]] && ok "GET without cookies: 401" || bad "GET without cookies: expected 401, got $code"
  code="$(runtime_call "" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d '{"intent":"continue"}')"
  [[ "$code" == "401" ]] && ok "continue without cookies: 401" || bad "continue without cookies: expected 401, got $code"
  for intent in start OPEN; do
    code="$(runtime_call "$alice" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d "{\"intent\":\"$intent\"}")"
    [[ "$code" == "400" ]] && ok "an intent the routes do not know (\"$intent\"): 400" || bad "intent \"$intent\": expected 400, got $code"
  done
  code="$(runtime_call "$alice" POST "$routes/$fresh/runtime")"
  [[ "$code" == "400" ]] && ok "no body at all: 400" || bad "a POST without a body: expected 400, got $code"
  # One answer for everything the caller may not use: the frontend reads a 404
  # as "the control plane has no such interface yet".
  fixture_answer refusals.forbidden.body > "$state/g5-forbidden.want"
  code="$(runtime_call "$bob" GET "$routes/$fresh/runtime")"
  [[ "$code" == "403" ]] && ok "another user's session: 403, not 404" || bad "bob reading alice's session: expected 403, got $code"
  check "the refusal is the fixture's" same_json "$state/g5-answer.json" "$state/g5-forbidden.want"
  code="$(runtime_call "$bob" POST "$routes/$fresh/runtime" -H 'content-type: application/json' -d '{"intent":"continue"}')"
  [[ "$code" == "403" ]] && ok "another user cannot continue it either: 403" || bad "bob continuing alice's session: expected 403, got $code"
  code="$(runtime_call "$alice" GET "$routes/ses_missing/runtime")"
  [[ "$code" == "403" ]] && ok "a session that does not exist: 403, the same answer" || bad "an unknown session: expected 403, got $code"
  check "so that its existence stays private" same_json "$state/g5-answer.json" "$state/g5-forbidden.want"
  code="$(runtime_call "$alice" GET "$relay/api/workspaces/ws-nope/agent-sessions/$fresh/runtime")"
  [[ "$code" == "403" ]] && ok "a workspace that does not exist: 403" || bad "an unknown workspace: expected 403, got $code"
  runtime_ids > "$state/g5-ids-4.txt"
  [[ -z "$(comm -13 "$state/g5-ids-3.txt" "$state/g5-ids-4.txt")" ]] && ok "none of it started anything on the runtime" || bad "a refused call started a session"
  gate_done 5
fi

printf '\n\033[1mSmoke finished: %s passed, %s failed. Samples in %s\033[0m\n' "$pass" "$fail" "$state"
info "The OpenCode stack is left running; the relay is stopped. Remove the stack with: scripts/opencode-smoke.sh cleanup"
[[ $fail -eq 0 ]]
