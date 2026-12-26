#!/usr/bin/env bash
# Entrypoint of innoscale-opencode-runtime:<pinId>.
#
# Renders the OpenCode configuration from the environment and starts the server. The variables are
# the image's contract with the Broker and the control plane; resource/opencode/pins/<pinId>/README.md
# is their documentation. `pin.mjs smoke` configures a local run the same way.
#
# The image starts as root and the server never does: started as root, this script starts itself again
# as uid 1000 before anything else, gives the runtime user the empty directories a host has just
# mounted, keeps what the runtime user must not change in a document of root's, and starts Agent
# Sandbox's daemon as root only when asked for it (INNOSCALE_ENVD=on). The server itself is started in
# the workspace, whatever directory the host started the container in. All of this is below.
set -euo pipefail

fail() {
  echo "innoscale-opencode: $*" >&2
  exit 64
}

# The bio research harness this image carries (resource/bio-harness of the repository, variant
# v65-oc-qw4): the plugins, the research method in AGENTS.md, the tools of bio_tools.py and the
# literature search MCP server, as a fragment of OpenCode configuration that `document` merges below.
# The skills are a directory of SKILL.md folders the fragment registers. All of it is baked under
# /opt/innoscale and named absolutely: /workspace and /data are mount points, and anything baked
# there is hidden the moment a host mounts a volume over it. A host that mounts its own harness or
# skills elsewhere says so with these.
: "${INNOSCALE_BIO_HARNESS_DIR:=/opt/innoscale/bio-harness}"
: "${INNOSCALE_BIO_CONFIG:=$INNOSCALE_BIO_HARNESS_DIR/harness-config.json}"

# Which search the model gets. `document` reads it: with the harness's own case-local relay configured
# the model keeps `deepseek_search`, and without one that tool cannot work, so it is dropped and a note
# from this image tells the model to use `websearch` instead.
#
# Decided here, at the top, because both documents are rendered from it and they are rendered in
# different phases of this script: root renders its own in /etc/opencode, which OpenCode reads after
# every other, and the runtime user renders the one with the credential. Decided any later than this,
# root would render the document that decides with the default -- measured on v2.4.3-bio9, where a
# container started with DSH_SEARCH_BASE_URL offered `deepseek_search` and carried the note saying no
# tool of that name is offered, 879 characters of the measured prompt that contradict the tool list.
bio_search=websearch
case "${DSH_SEARCH_BASE_URL:-}" in
  http://127.0.0.1:*/v1/tools) [ -n "${DSH_SEARCH_API_KEY:-}" ] && bio_search=deepseek ;;
esac
if [ "$bio_search" != deepseek ]; then
  tencent_sid="${TENCENT_WSA_SECRET_ID:-${TENCENTCLOUD_SECRET_ID:-}}"
  tencent_skey="${TENCENT_WSA_SECRET_KEY:-${TENCENTCLOUD_SECRET_KEY:-}}"
  if [ -n "${INNOSCALE_SEARCH_URL:-}" ] \
    || [ -n "${TENCENT_WSA_API_KEY:-}" ] \
    || { [ -n "$tencent_sid" ] && [ -n "$tencent_skey" ]; }; then
    bio_search=tencent
  fi
  unset tencent_sid tencent_skey
fi

# This entrypoint is configured by its environment alone. An argument appended to the launch command
# would be ignored by the server line at the end, and a host that gave one would take it as read. The one
# argument it takes is the mark of its own second run (below): started as root, this script starts itself
# again as the runtime's user, and hands that run what it found in three names in the environment. Only a
# run that carries the mark reads them. Given by a host instead, they said what was not there: a line at
# the end naming a document of root's where there was none, and a daemon as running that was not
# (found in the fourteenth round).
handoff=--innoscale-second-run
second_run=false
if [ "${1:-}" = "$handoff" ]; then
  second_run=true
  shift
fi
[ "$#" -eq 0 ] \
  || fail "this entrypoint takes no arguments; its configuration is the environment (resource/opencode/pins/<pinId>/README.md). It was given: $*"
if [ "$second_run" = false ]; then unset INNOSCALE_ENVD_STARTED INNOSCALE_KEPT_CONFIG INNOSCALE_HOST_CONFIG; fi

# A secret comes from its variable, or from the file its <NAME>_FILE variable points to. A value
# passed with `docker run -e` stays readable in the container's configuration; a mounted file does not.
# A file is read to its last line and no further: the CR of a file with Windows line endings is not
# part of the secret. With `trimmed`, the whitespace around the value is not either, as none of the
# keys ever has any. A file that is named and cannot be read is an error: a runtime started without
# its Relay credential would answer its health check and refuse every request.
secret() {
  local name="$1" trim="${2:-}" value file="${1}_FILE"
  value="${!name:-}"
  file="${!file:-}"
  if [ -z "$value" ] && [ -n "$file" ]; then
    [ -r "$file" ] || fail "cannot read $file, which ${name}_FILE names"
    value="$(cat "$file" 2>/dev/null)" || fail "cannot read $file, which ${name}_FILE names"
    value="${value%"${value##*[!$'\r']}"}"
  fi
  if [ -n "$trim" ]; then
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
  fi
  printf '%s' "$value"
}

# Agent Sandbox (腾讯云 AGS) manages a custom image through its own daemon, envd, which then has to be
# in the image and running: AGS's health check asks it for /health on port 49983. It is started on
# request only, INNOSCALE_ENVD=on. Until the platform has initialised it with its access token, whoever
# reaches that port can run commands and read the runtime user's files, the Relay key among them, so a
# sandbox on any other host wants nothing listening there.
#
# It is started once the server answers, by the image's own health check, so that AGS takes the sandbox
# for ready only when the runtime is. The wait gives up after ten seconds, so that a runtime that does
# not come up still leaves a sandbox AGS can log into and read the log of. The wait is started by this
# script and outlives its exec into the server, as that process's child; it then becomes the daemon
# itself, so nothing of it is left to be reaped, and it ends with the container. It gets neither the
# server password nor the Relay variables.
start_envd() {
  [ -x /usr/bin/envd ] \
    || fail "this image has no /usr/bin/envd, which INNOSCALE_ENVD=on asks for: build it with ENVD_IMAGE left at its default"
  (
    # The Relay variables go before the wait, which can last ten seconds: the environment of a process
    # is read from /proc by root, as the commands Agent Sandbox runs are. Each variable is named by its
    # prefix and unset by name: `unset` takes no pattern, and leaves a name it cannot read as one
    # without a word (bash 5.2, measured), which is how the daemon once kept them.
    for name in ${!INNOSCALE_RELAY_@} ${!INNOSCALE_SEARCH_@} ${!TENCENT_WSA_@} ${!TENCENTCLOUD_@}; do unset "$name"; done
    started=$SECONDS
    until /usr/local/bin/innoscale-opencode-healthcheck >/dev/null 2>&1 || [ $((SECONDS - started)) -ge 10 ]; do
      sleep 0.2
    done
    # The launch command may have started it already, as Agent Sandbox's own template does. The wait then
    # stays as a sleeping child of the server rather than ending: the server reaps nothing, so an ended
    # wait would stay behind as a zombie.
    if (exec 3<>"/dev/tcp/127.0.0.1/49983") 2>/dev/null; then exec sleep infinity; fi
    # The health check above needs the server password, and is run from this environment; the daemon
    # does not, and starts without it. A container started as root gets here before the run below has
    # dropped the variable itself.
    for name in ${!OPENCODE_SERVER_PASSWORD@}; do unset "$name"; done
    exec /usr/bin/envd -port 49983
  ) &
}

# Permission rules the control plane sets for every session in this sandbox (requirement F7: the user
# answers the App's own approval card with once, always or reject, and the control plane can still deny).
# Both are JSON arrays of { action, resource, effect }, each of the three a string and the effect one of
# allow, ask and deny, which is all that upstream keeps (packages/schema/src/permission.ts): a rule of any
# other shape is dropped there without a word, and a deny the control plane believed it had set would not
# exist (measured in the fourteenth round), so such a rule is refused here, at start, where it can be said.
# - INNOSCALE_PERMISSIONS are the rules every agent starts with. OpenCode evaluates its rules last match
#   first over the agent's rules and then the session's own `permissions`, so a session can tighten or
#   relax these: they are defaults, such as [{"action":"shell","resource":"*","effect":"ask"}] to ask
#   before every shell command.
# - INNOSCALE_POLICIES are decided after all of that and by every saved approval, so nothing a session
#   or a user does lifts them: [{"action":"tool.use","resource":"shell:rm -rf *","effect":"deny"}].
rules() {
  local name="$1" value="${2:-}"
  if [ -z "$value" ]; then
    printf '[]'
    return
  fi
  printf '%s' "$value" \
    | jq -e 'type == "array" and all(.[]; type == "object" and (.action | type == "string") and (.resource | type == "string") and (.effect | type == "string" and IN("allow", "ask", "deny")))' >/dev/null 2>&1 \
    || fail "set $name to a JSON array of { action, resource, effect } rules, each of the three a string and the effect one of allow, ask and deny: upstream keeps a rule of any other shape not, and says nothing"
  printf '%s' "$value"
}

# Everything the configuration is rendered from, read from the environment: once in the run as root,
# for the document it keeps, and once in the run as the runtime user, for that user's own. A variable
# that is missing or malformed stops the start here, with its name.
settings() {
  relay_url="${INNOSCALE_RELAY_BASE_URL:-}"
  [ -n "$relay_url" ] || fail "set INNOSCALE_RELAY_BASE_URL: the control plane's LLM Relay, OpenAI-compatible, including its /v1"
  [[ "$relay_url" =~ ^https?:// ]] \
    || fail "set INNOSCALE_RELAY_BASE_URL to an http:// or https:// URL: the control plane's LLM Relay, including its /v1"
  relay_key="$(secret INNOSCALE_RELAY_API_KEY trimmed)"
  [ -n "$relay_key" ] \
    || fail "set INNOSCALE_RELAY_API_KEY (or INNOSCALE_RELAY_API_KEY_FILE) to this sandbox's short-lived Relay credential: it is empty"
  relay_model="${INNOSCALE_RELAY_MODEL:=innoscale-relay}"
  # How large the model behind the Relay is, in tokens. The runtime fits each prompt into the context window,
  # summarising the conversation as it nears it, and asks for at most the output limit in a reply, so both
  # should describe the real model: a window stated larger than the real one is a prompt the model refuses,
  # one turn deep into a long conversation. The defaults are OpenCode's own for a model it knows nothing
  # about (packages/schema/src/model.ts, Model.Info.default).
  # InnoScale: the four showcase cases were measured with a 1,000,000-token window and an 8,192-token
  # reply limit -- the harness's own provider block said so, in a key 2.4.3 does not read -- so those
  # were this image's defaults in place of OpenCode's for a model it knows nothing about. A Broker that
  # passes its own values still decides.
  #
  # 2026-12-14 (bio13): the reply limit's default is now 32,768, because 8,192 no longer leaves room for
  # an answer. Measured against the Relay this harness is pointed at: a single bio question at
  # max_tokens 8192 comes back finish_reason=length with reasoning_tokens 8192 and ZERO characters of
  # content -- and it does that with no reasoning_effort sent at all, so this is the model counting its
  # own thinking against the reply limit, not the effort knob. In the live four-case run that day two of
  # five case-01 attempts lost turns to it (output 0, reasoning >= 8000, finish=length) and never
  # committed a final answer; at 32,768 those turns disappear. The window is unchanged, nothing else in
  # the harness changed, and INNOSCALE_RELAY_OUTPUT still overrides -- pass 8192 to get the measured
  # value back.
  relay_context="${INNOSCALE_RELAY_CONTEXT:-1000000}"
  relay_output="${INNOSCALE_RELAY_OUTPUT:-32768}"
  [[ "$relay_context" =~ ^[1-9][0-9]*$ ]] \
    || fail "set INNOSCALE_RELAY_CONTEXT to the Relay model's context window in tokens, a positive integer"
  [[ "$relay_output" =~ ^[1-9][0-9]*$ ]] \
    || fail "set INNOSCALE_RELAY_OUTPUT to the longest reply the Relay model can give in tokens, a positive integer"
  permissions="$(rules INNOSCALE_PERMISSIONS "${INNOSCALE_PERMISSIONS:-}")"
  policies="$(rules INNOSCALE_POLICIES "${INNOSCALE_POLICIES:-}")"
}

# The OpenCode configuration as a JSON document. OpenCode also brings providers of its own from the
# catalog in the binary, and one of them, `opencode`, serves models that need no credential at all,
# from a public endpoint. Without more, every client is offered those beside the Relay's model, and a
# session that picks one sends the conversation there, past the Relay, wherever the sandbox can reach
# the Internet. So the Relay is made the one provider in use: a later statement decides over an
# earlier one, and the two that say so come after the Broker's, so that nothing the Broker passes
# turns another one on either. The sharing of sessions stays off, as it was.
#
# `document own` is the runtime user's: it adds the model to start sessions with and the permission
# defaults, which a session may tighten or relax. `document pinned` is what the user must not be able to
# change, for the run as root to keep (see below). The Broker's policies, passed by variable, are
# in the user's own in any case, below a document of the host's and above what a session asks for;
# they are in the pinned one too when no document of the host's is mounted, and then only there would
# the agent's rewrite of its own file drop them. With a document of the host's mounted the pinned one
# carries none: it would outrank the host's, and what the host denied is not the host variable's to lift.
# The pinned one names the Relay's address but carries no credential: the key is the user's document's,
# which upstream merges under it key by key, and /etc/opencode may be a directory of the host's that is
# mounted there, writable, where nothing of the sandbox's credentials is to be written. The Relay key
# reaches jq through a file descriptor, not its command line, where every process of this user could
# read it.
document() {
  # The harness goes into both documents, and the two take different parts of it.
  #
  # The user's own gets all of it: the agents, the plugins, the instructions, the MCP servers. That
  # document is the runtime user's to write, which is the uid the agent's own shell runs as, and the
  # server takes a changed file up within seconds -- measured on v2.4.3-bio7, where rewriting
  # `agents.bioeval.permissions` into an allow-all handed the next session `skill`, `execute` and
  # `question`, and they worked: `skill` returned a skill in full. Through v2.4.3-bio7 the harness
  # was in that document alone, so the deny rules the measurement is defined by were configuration
  # the measured agent could lift.
  #
  # So root's document, which nothing in the sandbox can write, carries the whole harness too:
  # OpenCode reads /etc/opencode after every other document, so it decides (the pin says so where it
  # writes that file). The credential, the model and the Broker's permissions stay out of it, as
  # they always were. Pinning only the agents is not enough -- measured on v2.4.3-bio8, which did
  # that: rewriting `default_agent` still sent the next session to another agent, and `plugins: []`
  # still took the budget guard out. The whole fragment holds all three.
  #
  # Measured after the change: what bioeval, bioresearch and the verifier are sent -- system prompt
  # and tool definitions -- hashes exactly as before (so nothing about the measurement moved), the
  # budget footer still appears once per result (the plugins are not loaded twice), and
  # INNOSCALE_DEFAULT_AGENT still switches the default agent.
  local harness='{}'
  if [ -r "$INNOSCALE_BIO_CONFIG" ]; then
    harness="$(cat "$INNOSCALE_BIO_CONFIG")" \
      || fail "cannot read $INNOSCALE_BIO_CONFIG, which INNOSCALE_BIO_CONFIG names"
    printf '%s' "$harness" | jq -e 'type == "object"' >/dev/null 2>&1 \
      || fail "$INNOSCALE_BIO_CONFIG is not a JSON object: it is the harness's OpenCode configuration"
  fi
  jq -n \
    --arg model "$relay_model" \
    --arg url "$relay_url" \
    --rawfile key <(printf '%s' "$relay_key") \
    --argjson context "$relay_context" \
    --argjson output "$relay_output" \
    --argjson permissions "$permissions" \
    --argjson policies "$(if [ "$1" = own ] || [ -z "${2:-}" ]; then printf '%s' "$policies"; else printf '[]'; fi)" \
    --argjson own "$([ "$1" = own ] && printf true || printf false)" \
    --argjson harness "$harness" \
    --arg default_agent "${INNOSCALE_DEFAULT_AGENT:-}" \
    --arg effort "${INNOSCALE_RELAY_REASONING_EFFORT-high}" \
    --arg search "${bio_search:-websearch}" \
    --arg wsprovider "${INNOSCALE_WEBSEARCH_PROVIDER:-}" \
    --arg note "$INNOSCALE_BIO_HARNESS_DIR/search-note.md" \
    --arg tencent_note "$INNOSCALE_BIO_HARNESS_DIR/search-note-tencent.md" \
    '({
    providers: {
      innoscale: ({
        name: "InnoScale",
        package: "@opencode/ai/providers/openai-compatible",
        settings: (if $own then { baseURL: $url, apiKey: $key } else { baseURL: $url } end),
        models: { ($model): { name: $model, limit: { context: $context, output: $output } } }
      }
      # INNOSCALE_RELAY_REASONING_EFFORT, when set, is sent with every chat request as
      # reasoning_effort. The measured runs asked this model for high effort, in a 2.1.4 provider key
      # 2.4.3 does not have for an openai-compatible endpoint; a body overlay is the equivalent that
      # does reach the request. `high` by default, to match those runs;
      # INNOSCALE_RELAY_REASONING_EFFORT set to off, none or the empty string sends nothing, for a
      # Relay that refuses the field.
      + (if $effort == "" or $effort == "off" or $effort == "none" then {}
         else { body: { reasoning_effort: $effort } } end))
    },
    share: "disabled",
    policies: ($policies + [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "innoscale", effect: "allow" }
    ])
  }
  + (if $own then { model: ("innoscale/" + $model), small_model: ("innoscale/" + $model) } else {} end)
  + (if $own and ($permissions | length) > 0 then { permissions: $permissions } else {} end)) as $base
  | (if ($harness | length) > 0 then
      # Recursive merge with the image to the right: where both say something, the image decides, so
      # the Relay stays the one provider and the model stays the one model. The ordered lists are
      # concatenated instead, the harness first: in 2.4.3 the last matching rule decides, so the
      # rules of the Broker and of the provider lockdown keep the last word over the harness.
      ($harness * $base)
      | (($harness.permissions // []) + ($base.permissions // [])) as $rules
      | (if ($rules | length) > 0 then .permissions = $rules else del(.permissions) end)
      | .policies = (($harness.policies // []) + $base.policies)
    else $base end)
  | (if $default_agent != "" then .default_agent = $default_agent else . end)
  # Search provider selection (no apostrophes inside this single-quoted jq script):
  #   - deepseek: keep case-local deepseek_search, drop web
  #   - tencent: keep web (exposed as web_search via Tencent WSA), drop deepseek, disable built-in
  #              websearch (prepend policy so the last 2 provider.use rules stay intact for restart
  #              detection), deny websearch action on harness agents, and append search-note-tencent.md
  #   - websearch: drop deepseek and web, keep built-in websearch, and append search-note.md
  | (if ($harness | length) > 0 then
       if $search == "deepseek" then
         del(.mcp.servers.web)
       elif $search == "tencent" then
         del(.mcp.servers.deepseek)
         | (if $own then
              (env | with_entries(select(
                (.key | IN(
                  "INNOSCALE_SEARCH_URL",
                  "INNOSCALE_SEARCH_API_KEY",
                  # The credential the gateway mode authenticates with.
                  # INNOSCALE_SEARCH_API_KEY above cannot reach a sandbox at
                  # all: the control-plane gate refuses any name ending in
                  # _API_KEY. Without this line the search server is handed an
                  # address and no way to prove who it is, and the proxy
                  # answers 401 -- measured on bio19 before this line existed.
                  "INNOSCALE_RELAY_API_KEY",
                  "TENCENT_WSA_API_KEY",
                  "TENCENT_WSA_SECRET_ID",
                  "TENCENT_WSA_SECRET_KEY",
                  "TENCENT_WSA_TOKEN",
                  "TENCENTCLOUD_SECRET_ID",
                  "TENCENTCLOUD_SECRET_KEY",
                  "TENCENTCLOUD_TOKEN"
                )) and (.value | type == "string" and length > 0)
              ))) as $wsa_env
              | if ($wsa_env | length) > 0 and (.mcp.servers.web | type) == "object" then
                  .mcp.servers.web.environment = ((.mcp.servers.web.environment // {}) + $wsa_env)
                else . end
            else
              del(.mcp.servers.web)
            end)
         | .websearch = false
         | .policies = ([{ action: "tool.use", resource: "websearch:*", effect: "deny" }] + (.policies // []))
         | (if (.agents | type) == "object" then
              .agents |= with_entries(
                if (.value | type) == "object" and (.value.permissions | type) == "array" then
                  .value.permissions += [{ action: "websearch", resource: "*", effect: "deny" }]
                else . end
              )
            else . end)
         | .instructions = ((.instructions // []) + [$tencent_note])
       else
         del(.mcp.servers.deepseek, .mcp.servers.web)
         | .instructions = ((.instructions // []) + [$note])
         | (if $wsprovider != "" then .websearch = { provider: $wsprovider } else . end)
       end
     else . end)'
}

# The image starts as root; the server never does. Started as root, this script does what only root can
# and starts itself again as the runtime's user, uid 1000, and it is that second run that starts the
# server. So whatever user the host starts the container with, the server and every process it starts
# run as uid 1000. Root at the start is for Agent Sandbox's daemon: it can start a command only as
# root. As any other user every command AGS or its SDK asks it for fails with "operation not
# permitted", in a privileged container as well (measured), so the daemon would answer the health
# check and nothing more, and a sandbox that could be reached could not be logged into.
#
# Root also keeps a document of what the runtime user must not change. The user's own configuration is
# the user's to write, and the agent works as that user: it can rewrite the file to bring another
# provider back, to point the Relay's provider elsewhere, to drop the Broker's policies or to turn
# sharing on, and the server reloads a changed file within seconds (measured). OpenCode reads the
# documents in /etc/opencode after every other, so their settings override the user's, and ranks their
# policies before theirs (packages/core/src/config.ts). Root-owned and readable by uid 1000, such a
# document cannot be rewritten from inside the sandbox. It is written anew at each start, so that it
# says what this start's environment says. A document a host has mounted at one of the two names is
# left as it is, and the entrypoint's goes under the other; without root, or where /etc cannot be
# written, there is none of the entrypoint's: the lockdown is in the user's own configuration only,
# the start says so in a warning, and the line at the end says where the lockdown lives.
#
# The two directories the server works in may be volumes the host has just mounted: empty, and of
# root's, as a fresh volume is. The server runs as uid 1000 and could write in neither, and the run
# below would say so and stop. Root here can make a directory the runtime user's, and does while it
# holds nothing, so that a volume works as it is mounted. A directory of the workspace with something
# in it is somebody's, and is left as it is; so is the workspace altogether when the Broker says it is
# read-only on purpose (INNOSCALE_WORKSPACE_READ_ONLY). What lies under the data directory is the
# server's own, and a directory of root's there is given be it empty or not (give, below). The workspace
# comes first: the data directory may lie inside it, and making that would leave the workspace no longer
# empty to give. A host that starts the container as another user has no root to do this, and the run
# below refuses such a directory, saying why.
#
# A host that wants nothing of the container as root starts it with another user (`docker run --user
# 1000:1000`): all of this is skipped then, and INNOSCALE_ENVD=on starts the daemon as that user.
#
# Gives a directory to the runtime user when that user cannot write in it and it is empty, as a volume
# just mounted is. With `roots`, a directory of root's is given as well, be it empty or not: those are
# the data directory and the server's own under it, which are nobody's checkout, and those the container
# runtime has made for a volume mounted under them (see below). Anything else is somebody's, and is left
# as it is, for the run below to report. Only the directory itself is given, never what lies in it.
give() {
  local directory="$1" roots="${2:-}"
  [ -d "$directory" ] || return 0
  setpriv --reuid=1000 --regid=1000 --init-groups sh -c '[ -w "$1" ]' innoscale "$directory" 2>/dev/null && return 0
  if [ -n "$(ls -A "$directory" 2>/dev/null)" ] && { [ -z "$roots" ] || [ "$(stat -c %u "$directory" 2>/dev/null)" != 0 ]; }; then
    return 0
  fi
  # What cannot be changed, on a volume that does not take it, is left for the run below to report.
  chown 1000:1000 "$directory" 2>/dev/null && chmod u+w "$directory" 2>/dev/null || true
}
if [ "$(id -u)" = 0 ]; then
  runtime_user="$(getent passwd 1000 | cut -d: -f1 || true)"
  [ -n "$runtime_user" ] || fail "this image has no account of uid 1000, and the server does not run as root"
  # Supplementary groups are set with a capability, CAP_SETGID, which a hardened host may have taken
  # from root too. Without it the server would keep root's group, so it is not started at all then.
  setpriv --reuid=1000 --regid=1000 --init-groups true 2>/dev/null \
    || fail "started as root without the capability to change group, and the server does not run as root: start the container with --user 1000:1000"
  envd_started=""
  if [ "${INNOSCALE_ENVD:-off}" = "on" ]; then start_envd; envd_started="INNOSCALE_ENVD_STARTED=1"; fi
  settings
  # Under the first of OpenCode's two names in /etc/opencode that root can write its own. The other
  # may be taken by a document a host has mounted there, which root cannot replace; upstream reads
  # both as managed documents. With a document of the host's there, the entrypoint's says only what
  # the image stands for, the provider lockdown: it would outrank the host's for anything else, and
  # the Broker's policies are then the host's document's to hold, as before. A document from an
  # earlier start of this same container is the entrypoint's own, and is replaced.
  mounted=""
  # The documents of the host's, comma-separated for the hand-off, and the names they are at: each is left
  # as it is.
  host_config=""
  of_host=""
  hosts=()
  for name in opencode.json opencode.jsonc; do
    if [ -e "/etc/opencode/$name" ] \
      && ! { [ -O "/etc/opencode/$name" ] \
        && jq -e '.providers.innoscale.package == "@opencode/ai/providers/openai-compatible" and (.policies[-2:] == [{"action":"provider.use","resource":"*","effect":"deny"},{"action":"provider.use","resource":"innoscale","effect":"allow"}])' "/etc/opencode/$name" >/dev/null 2>&1; }; then
      mounted=1
      of_host="${of_host:+$of_host,}/etc/opencode/$name"
      hosts+=("$name")
    fi
  done
  host_config="${of_host:+INNOSCALE_HOST_CONFIG=$of_host}"
  kept=""
  kept_config=""
  # Whether a name was the entrypoint's to write at: with both the host's, the warning below would tell of
  # a failure what is the arrangement.
  writable=""
  for name in opencode.json opencode.jsonc; do
    # A document of the host's at this name is not replaced. One mounted here as a file of its own cannot
    # be (the rename fails, the device busy), which is why the checks of the thirteenth round found the
    # entrypoint's going under the other name; one in a directory of the host's that is mounted here
    # read-write could be, and was, the Broker's rules with it (found in the fourteenth round).
    case " ${hosts[*]} " in
      *" $name "*) continue ;;
    esac
    writable=1
    managed="/etc/opencode/$name"
    if mkdir -p /etc/opencode 2>/dev/null \
      && document pinned ${mounted:+hosts} 2>/dev/null > "$managed.new" \
      && mv -f "$managed.new" "$managed" 2>/dev/null; then
      # Readable by the group of uid 1000; where the group cannot be set, by every account, of which the
      # image has root and the runtime user only.
      { chmod 0640 "$managed" && chgrp 1000 "$managed" 2>/dev/null; } || chmod 0644 "$managed" 2>/dev/null || true
      # A document the server cannot read would stop it from starting: it is read as the runtime user here.
      if setpriv --reuid=1000 --regid=1000 --init-groups cat "$managed" >/dev/null 2>&1; then
        kept="$managed"
        kept_config="INNOSCALE_KEPT_CONFIG=$managed"
        break
      fi
      rm -f "$managed"
    fi
    rm -f "$managed.new"
  done
  if [ -z "$kept" ] && [ -n "$writable" ]; then
    echo "innoscale-opencode: warning: could not write a document in /etc/opencode readable by uid 1000; the Relay as the one provider in use, the Broker's policies and disabled sharing are in the runtime user's own configuration only, which the agent can rewrite and the server reloads, unless a document mounted there says them too" >&2
  fi
  data_directory="${INNOSCALE_DATA_DIR:-/data/opencode}"
  directories=()
  [ -n "${INNOSCALE_WORKSPACE_READ_ONLY:-}" ] || directories+=("${INNOSCALE_WORKSPACE_DIR:-/workspace}")
  directories+=("$data_directory")
  for directory in "${directories[@]}"; do
    # Made when a host has mounted a volume where its parent is, so that there is a directory to give.
    [ -d "$directory" ] || mkdir -p "$directory" 2>/dev/null || true
    give "$directory"
  done
  # A volume a host has mounted somewhere under the data directory, as the writable clone of a read-only
  # checkout is under the worktree root, has had the directories above it made by the container runtime:
  # of root's, and no longer empty. The server would have made them itself, and could not so much as make
  # its log directory beside them; it would end at once after saying that it is listening.
  for directory in "$data_directory" "$data_directory/data" "$data_directory/data/opencode" "$data_directory/data/opencode/worktree" \
                   "$data_directory/config" "$data_directory/config/opencode" "$data_directory/cache" "$data_directory/state"; do
    give "$directory" roots
  done
  # OpenCode's own configuration directory, written here so that it is root's.
  #
  # Through v2.4.3-bio9 that directory was $XDG_CONFIG_HOME/opencode, under the mounted data volume and
  # owned by uid 1000, which is the uid the model's `shell` tool runs as. The document there is only
  # part of what OpenCode reads in it. Measured on v2.4.3-bio9: a file the sandbox wrote at
  # $XDG_CONFIG_HOME/opencode/AGENTS.md was read as instructions into the next session's system prompt
  # and into the verifier subagent's -- the audit is meant to be independent of what it audits -- and an
  # `mcp.servers` entry of the sandbox's own, in that document or in a sibling opencode.jsonc that no
  # start rewrites, put another tool in the next session's tool list. What root's document in
  # /etc/opencode says still decides: the agents, their deny rules, the plugins and the default agent
  # could not be rewritten (measured again here). What is only added to has nothing to override it.
  #
  # So the directory itself is taken away. Root renders the whole document, the credential with it, in a
  # directory of its own that uid 1000 can read and not write, and OPENCODE_CONFIG_DIR names it: with
  # that variable set, upstream reads that directory in place of the one under XDG_CONFIG_HOME, and
  # nothing the sandbox can write is configuration any more (measured: GET /api/config then lists
  # /etc/opencode and this directory, and the volume's not at all). A container started as another user
  # has no root for this and keeps the old arrangement, with a warning that says what stays open.
  bio_user_config=""
  user_config_directory="${INNOSCALE_BIO_USER_CONFIG_DIR:-/run/innoscale-opencode/config}"
  if mkdir -p "$user_config_directory" 2>/dev/null \
    && (umask 077 && document own > "$user_config_directory/opencode.json.new") 2>/dev/null \
    && mv -f "$user_config_directory/opencode.json.new" "$user_config_directory/opencode.json" 2>/dev/null; then
    # Readable by the group of uid 1000, writable by root alone; the directory likewise, so that no
    # second document can be put beside it. Where the group cannot be set, readable by every account,
    # of which this image has root and the runtime user only -- as the pin does for its own document.
    { chgrp 1000 "$user_config_directory" "$user_config_directory/opencode.json" 2>/dev/null \
      && chmod 0750 "$user_config_directory" && chmod 0640 "$user_config_directory/opencode.json"; } \
      || { chmod 0755 "$user_config_directory" 2>/dev/null && chmod 0644 "$user_config_directory/opencode.json" 2>/dev/null; } \
      || true
    # A document the server cannot read would leave it without the Relay, and one the sandbox can write
    # would be no better than the volume's: both are checked as the runtime user, here, where the old
    # arrangement is still there to fall back to.
    if setpriv --reuid=1000 --regid=1000 --init-groups \
         sh -c '[ -r "$1/opencode.json" ] && [ ! -w "$1/opencode.json" ] && [ ! -w "$1" ]' \
         innoscale "$user_config_directory" 2>/dev/null; then
      bio_user_config="INNOSCALE_BIO_USER_CONFIG=$user_config_directory"
    else
      rm -f "$user_config_directory/opencode.json"
    fi
  else
    rm -f "$user_config_directory/opencode.json.new" 2>/dev/null || true
  fi
  exec setpriv --reuid=1000 --regid=1000 --init-groups \
    env -u INNOSCALE_ENVD $envd_started $kept_config $host_config $bio_user_config HOME="$(getent passwd 1000 | cut -d: -f6)" \
    USER="$runtime_user" LOGNAME="$runtime_user" "$0" "$handoff" "$@"
fi

settings

# The server password is the one credential everything inside this sandbox could read if it were given one: a
# file the Broker mounts stays readable by this user, and a variable stays in the environment the server was
# started with. With the Gateway presenting tickets there is no need for it: without one the server makes up a
# password that nobody knows, and tickets are the only way in. A Broker that still presents the password may
# pass it here, and then has made sure itself that nothing inside the sandbox can read it.
server_password="$(secret OPENCODE_SERVER_PASSWORD)"

# The Gateway may also present Runtime Tickets, signed by the control plane (requirement §6.4, item 2). The
# image needs only the public key they are checked against, so it is not a secret and stays in the
# environment; like the others it may come from a file. Without a key the server refuses every ticket.
ticket_key="$(secret INNOSCALE_TICKET_PUBLIC_KEY trimmed)"
# A key in base64url may arrive wrapped over lines, or with a CR at each; whitespace is never part of it.
if [ -n "$ticket_key" ] && [[ "$ticket_key" != -----BEGIN* ]]; then
  ticket_key="$(printf '%s' "$ticket_key" | tr -d '[:space:]')"
fi
# The server reads the key on its first request, and a key it cannot use would make every request answer
# 500 with nothing in the log to say why. So it is checked here, at start: Ed25519 only, as PEM or as its
# 32 raw bytes in base64url, which is all the server accepts (packages/server/src/auth.ts). What is
# checked is the DER encoding of the key, whose first bytes name the algorithm.
ticket_key_der() {
  local key="$1" body
  if [[ "$key" == -----BEGIN* ]]; then
    printf '%s\n' "$key" | openssl pkey -pubin -outform der 2>/dev/null || true
    return
  fi
  body="$(printf '%s' "$key" | tr '_-' '/+')"
  body="${body}$(printf '%*s' "$(( (4 - ${#body} % 4) % 4 ))" '' | tr ' ' '=')"
  printf '\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00'
  printf '%s' "$body" | base64 -d 2>/dev/null || true
}
if [ -n "$ticket_key" ]; then
  der="$(ticket_key_der "$ticket_key" | od -An -tx1 | tr -d ' \n' || true)"
  [ "${#der}" = 88 ] && [[ "$der" == 302a300506032b6570032100* ]] \
    || fail "INNOSCALE_TICKET_PUBLIC_KEY must be an Ed25519 public key: PEM, or its 32 bytes in base64url"
  [ -n "${INNOSCALE_SANDBOX_ID:-}" ] \
    || fail "set INNOSCALE_SANDBOX_ID: this sandbox's own id, which every ticket must name"
  export INNOSCALE_TICKET_PUBLIC_KEY="$ticket_key"
  tickets="accepted"
else
  unset INNOSCALE_TICKET_PUBLIC_KEY INNOSCALE_TICKET_PUBLIC_KEY_FILE INNOSCALE_SANDBOX_ID
  tickets="refused"
fi
[ -n "$server_password" ] || [ -n "$ticket_key" ] \
  || fail "set OPENCODE_SERVER_PASSWORD (or OPENCODE_SERVER_PASSWORD_FILE), or INNOSCALE_TICKET_PUBLIC_KEY: with neither, nothing could reach the server"

: "${PORT:=4096}"
: "${INNOSCALE_HOSTNAME:=0.0.0.0}"
: "${INNOSCALE_WORKSPACE_DIR:=/workspace}"
: "${INNOSCALE_DATA_DIR:=/data/opencode}"
# The server lets a request name only this directory and the worktrees under the data directory, or any
# directory at all when the variable is not in its environment (pin patch: keep requests inside the workspace).
export INNOSCALE_WORKSPACE_DIR

# Everything OpenCode writes goes under the data directory, so a checkpoint of that one directory
# is a checkpoint of the sandbox's whole execution state (the L2 SQLite database lives there).
export XDG_DATA_HOME="$INNOSCALE_DATA_DIR/data"
export XDG_CONFIG_HOME="$INNOSCALE_DATA_DIR/config"
export XDG_CACHE_HOME="$INNOSCALE_DATA_DIR/cache"
export XDG_STATE_HOME="$INNOSCALE_DATA_DIR/state"
for directory in "$INNOSCALE_WORKSPACE_DIR" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME"; do
  mkdir -p "$directory" 2>/dev/null || fail "cannot create $directory; mounted volumes must be writable by uid $(id -u)"
done
# One of the server's own directories that is there and that this user cannot write in was made above a
# volume the host mounted under the data directory, as root's. Started as root, the run above gave it to
# this user; started as another user there is no root to, and the server would end at once, after saying
# that it is listening, at the first directory of its own it cannot make.
for directory in "$XDG_DATA_HOME" "$XDG_DATA_HOME/opencode" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_STATE_HOME"; do
  if [ -d "$directory" ] && [ ! -w "$directory" ]; then
    fail "$directory is not writable by uid $(id -u), and the server writes under it: make the mounted volume writable by that user, or start the container as root, whose entrypoint gives it to this user"
  fi
done
# The server itself writes only under the data directory. The agent's work is writes in the workspace: its
# file tools, its shell commands. A workspace this user cannot write to, as a root-owned volume from the
# host is, is a sandbox that starts, passes its health check and cannot do its job; so it is refused here,
# where the reason can be said. A Broker that mounts the workspace read-only on purpose, its sessions
# working in worktrees under the data directory, says so with INNOSCALE_WORKSPACE_READ_ONLY=1.
if [ -z "${INNOSCALE_WORKSPACE_READ_ONLY:-}" ] && [ ! -w "$INNOSCALE_WORKSPACE_DIR" ]; then
  fail "$INNOSCALE_WORKSPACE_DIR is not writable by uid $(id -u), and the agent's tools work there: make the mounted volume writable by that user, or set INNOSCALE_WORKSPACE_READ_ONLY=1 if it is read-only on purpose"
fi
# With the workspace read-only on purpose, sessions work in a clone of it that the host has mounted under
# the worktree root, which the server admits (pin patch: keep requests inside the workspace). One this
# user cannot write to makes a session that can read and do nothing else; the server starts all the same,
# so it is said here, where it can be seen.
if [ -d "$XDG_DATA_HOME/opencode/worktree" ] && [ ! -w "$XDG_DATA_HOME/opencode/worktree" ]; then
  echo "innoscale-opencode: warning: $XDG_DATA_HOME/opencode/worktree is not writable by uid $(id -u): no worktree can be made under the data directory; make the mounted volume writable by that user" >&2
fi
if [ -d "$XDG_DATA_HOME/opencode/worktree" ]; then
  for directory in "$XDG_DATA_HOME/opencode/worktree"/*/; do
    directory="${directory%/}"
    [ -d "$directory" ] && [ ! -w "$directory" ] \
      && echo "innoscale-opencode: warning: $directory is not writable by uid $(id -u): a session there can read the checkout, and neither write in it nor make a worktree of it; make the mounted volume writable by that user" >&2
  done
fi

# Where the lockdown of the configuration lives: in the document the run as root kept, when it kept
# one, and in the runtime user's own in any case. A document of the host's that is mounted in
# /etc/opencode without one of root's says what the host put in it, no more. One at opencode.jsonc is
# read by upstream after every other document, the entrypoint's included, so what it says is the last
# word: said in the line at the end, and in a warning of its own.
if [ -n "${INNOSCALE_KEPT_CONFIG:-}" ]; then
  lockdown="in $INNOSCALE_KEPT_CONFIG, root's, and in the runtime user's own configuration"
else
  lockdown="in the runtime user's own configuration only, which the agent can rewrite"
fi
# Each document of the host's is named, and one at opencode.jsonc is said to outrank the rest: upstream
# reads that name after every other document, the entrypoint's included. The run as root found them; started
# as another user, a document readable at one of the two names is the host's, there being no run that could
# have written one there. (Before the fourteenth round the line named the first of two only, and with both
# names the host's said no more than that there was one in /etc/opencode.)
host_documents=()
if [ "$second_run" = true ]; then
  [ -z "${INNOSCALE_HOST_CONFIG:-}" ] || host_documents=(${INNOSCALE_HOST_CONFIG//,/ })
else
  for name in opencode.json opencode.jsonc; do
    [ ! -r "/etc/opencode/$name" ] || host_documents+=("/etc/opencode/$name")
  done
fi
if [ "${#host_documents[@]}" -eq 1 ]; then
  lockdown="$lockdown, beside a document of the host's in ${host_documents[0]}"
elif [ "${#host_documents[@]}" -gt 1 ]; then
  lockdown="$lockdown, beside documents of the host's in ${host_documents[0]} and ${host_documents[1]}"
fi
for document in "${host_documents[@]}"; do
  case "$document" in
    *.jsonc)
      lockdown="$lockdown, $([ "${#host_documents[@]}" -eq 1 ] && printf 'which' || printf 'the latter') outranks both"
      echo "innoscale-opencode: warning: a document of the host's is mounted at $document, which upstream reads after every other document, the entrypoint's included: whether the Relay is the one provider in use, and whether sharing stays off, is for that document to say" >&2
      ;;
  esac
done
unset INNOSCALE_KEPT_CONFIG INNOSCALE_HOST_CONFIG

# Git refuses to work in a repository owned by another user ("detected dubious ownership"), and the checkout
# mounted at the workspace usually is one: cloned on the host, then handed over. The runtime would take it
# for a plain directory, without worktrees and without the VCS routes, and every git command the agent runs
# would fail the same way. That check protects the users of a shared machine from each other's repositories;
# this container has one user, and everything it reads is that user's own, so git is told to trust every
# directory. The App makes a worktree for each new session, so this is what keeps that flow working.
git config --global --add safe.directory '*' 2>/dev/null \
  || echo "innoscale-opencode: warning: could not tell git to trust the workspace; worktrees and the VCS routes need a checkout owned by uid $(id -u)" >&2
# An agent in a repository commits, and git refuses to without an identity. There is one by default, so
# that a commit works; the Broker may name the user the sandbox belongs to instead.
git config --global user.name "${INNOSCALE_GIT_USER_NAME:-InnoScale Sandbox}" 2>/dev/null \
  && git config --global user.email "${INNOSCALE_GIT_USER_EMAIL:-sandbox@innoscale.invalid}" 2>/dev/null \
  || echo "innoscale-opencode: warning: could not set a git identity; git commit in the sandbox will ask for one" >&2

# Tools such as `shell` run as child processes of the server and inherit its environment, so nothing
# secret may stay in it beyond what the server itself needs to start.
#
# - The Relay is the only configured provider in use. Its configuration goes into OpenCode's own global
#   config file, readable by this user only, and the Relay variables are dropped.
# - When the Broker passes a server password, the server reads it from the environment, and the pin's patch
#   makes it remove the variable from its own environment right after reading it. Without one, the server
#   makes up a password that nobody knows, and the Gateway's tickets are the only way in.
# The harness's own two files, where AGENTS.md tells the model to find them: it says to run
# `python bio_tools.py <command>` and to read the task from ./solver-prompt.txt, both in the session's
# working directory, which is the workspace. The workspace is usually a volume the Broker has just
# mounted, so they are copied in at each start. One already there is somebody's -- a checkout's own
# copy, or a question's -- and is left exactly as it is. INNOSCALE_BIO_SEED=off leaves the workspace
# untouched, for a host that puts them there itself.
bio_seeded=""
if [ "${INNOSCALE_BIO_SEED:-on}" = "on" ] && [ -d "$INNOSCALE_BIO_HARNESS_DIR" ]; then
  for file in bio_tools.py deepseek_search_mcp.py; do
    [ -r "$INNOSCALE_BIO_HARNESS_DIR/$file" ] || continue
    if [ ! -e "$INNOSCALE_WORKSPACE_DIR/$file" ]; then
      if cp "$INNOSCALE_BIO_HARNESS_DIR/$file" "$INNOSCALE_WORKSPACE_DIR/$file" 2>/dev/null; then
        bio_seeded="${bio_seeded:+$bio_seeded,}$file"
      else
        echo "innoscale-opencode: warning: could not copy $file into $INNOSCALE_WORKSPACE_DIR; the harness tells the model to run it there. Mount the workspace writable by uid $(id -u), or set INNOSCALE_BIO_SEED=off and put it there yourself" >&2
      fi
    fi
  done
  # Five of the baked skills (citation-management, experimental-design, humanizer-paper,
  # research-figure, scholar-ppt-cn) tell the model to run `python3 .skills/<name>/scripts/<script>.py`
  # -- a path relative to the session's working directory, because that is how the skill library is laid
  # out where these skills come from. Here the library is baked read-only under /opt/innoscale/skills,
  # so the command as written finds nothing. A symlink is enough, and it is only a name: measured
  # against this image, `glob **/*.py` and `grep` do not follow it, so what the agent sees of its
  # workspace is unchanged. A mount that cannot take a symlink costs the model one failed command and
  # no more -- the `skill` tool prints each skill's absolute base directory as well.
  skills_directory="$(jq -r '.skills[0] // empty' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || true)"
  if [ -n "$skills_directory" ] && [ -d "$skills_directory" ] &&
     [ ! -e "$INNOSCALE_WORKSPACE_DIR/.skills" ] && [ ! -L "$INNOSCALE_WORKSPACE_DIR/.skills" ]; then
    if ln -s "$skills_directory" "$INNOSCALE_WORKSPACE_DIR/.skills" 2>/dev/null; then
      bio_seeded="${bio_seeded:+$bio_seeded,}.skills"
    else
      echo "innoscale-opencode: warning: could not link $skills_directory into $INNOSCALE_WORKSPACE_DIR/.skills; the skills that tell the model to run a script under .skills/ will have to be read from $skills_directory instead" >&2
    fi
  fi
fi

# Which provider keys OpenCode has for its own search, for the start line. Which search the model gets
# is decided at the top of this script: root renders a document with it too.
bio_search_keys=""
for name in TAVILY_API_KEY EXA_API_KEY FIRECRAWL_API_KEY PARALLEL_API_KEY TINYFISH_API_KEY; do
  [ -n "${!name:-}" ] && bio_search_keys="${bio_search_keys:+$bio_search_keys,}${name%_API_KEY}"
done

# What the harness's plugins count against: at most this many model calls and this many seconds for
# one question. They are the figures every measurement of this harness was made at, and the defaults
# the plugins themselves fall back to; they are named here so that the start line can say them and a
# host can change them. BIOAGENT_DEADLINE_UNIX is deliberately not set: with it the plugins take this
# process for one question and keep one clock for its whole life, which is what a runner wants and a
# server does not (see the image's README and patch-plugins.py).
: "${BIOAGENT_MAX_REQUESTS:=64}"
: "${BIOAGENT_TIME_LIMIT_S:=3600}"
: "${BIOAGENT_SEARCH_CONTENT_CHARS:=6000}"
export BIOAGENT_MAX_REQUESTS BIOAGENT_TIME_LIMIT_S BIOAGENT_SEARCH_CONTENT_CHARS

config_directory="$XDG_CONFIG_HOME/opencode"
# Root rendered this document already, in a directory of its own (see the root phase above):
# OPENCODE_CONFIG_DIR names it, and then the directory the sandbox can write is no configuration of
# OpenCode's at all -- not a document of its own, not an AGENTS.md, not an agent, skill or MCP server.
# The document an earlier start left in the volume is removed: nothing reads it any more, and it holds
# the Relay key.
if [ -n "${INNOSCALE_BIO_USER_CONFIG:-}" ] \
  && [ -r "$INNOSCALE_BIO_USER_CONFIG/opencode.json" ] \
  && [ ! -w "$INNOSCALE_BIO_USER_CONFIG/opencode.json" ] && [ ! -w "$INNOSCALE_BIO_USER_CONFIG" ]; then
  rm -f "$config_directory/opencode.json" 2>/dev/null || true
  config_directory="$INNOSCALE_BIO_USER_CONFIG"
  export OPENCODE_CONFIG_DIR="$config_directory"
  bio_config_says="$config_directory/opencode.json, root's"
else
  mkdir -p "$config_directory" 2>/dev/null \
    || fail "cannot create $config_directory; mounted volumes must be writable by uid $(id -u)"
  (umask 077 && document own > "$config_directory/opencode.json") \
    || fail "cannot write OpenCode's configuration in $config_directory; mounted volumes must be writable by uid $(id -u)"
  bio_config_says="$config_directory/opencode.json, this user's own"
  echo "innoscale-opencode: warning: OpenCode's configuration directory is $config_directory, which uid $(id -u) can write, and the agent's shell runs as that uid: a second document beside this one, an AGENTS.md read into every system prompt, or an MCP server of its own is then the agent's to add, and only what root's document in /etc/opencode says cannot be changed. Start the container as root, whose entrypoint writes the document in a directory of its own instead" >&2
fi
unset INNOSCALE_BIO_USER_CONFIG
if [ -n "$server_password" ]; then
  export OPENCODE_SERVER_PASSWORD="$server_password"
else
  unset OPENCODE_SERVER_PASSWORD
fi
unset OPENCODE_SERVER_PASSWORD_FILE INNOSCALE_RELAY_API_KEY INNOSCALE_RELAY_API_KEY_FILE
unset INNOSCALE_RELAY_BASE_URL INNOSCALE_RELAY_MODEL INNOSCALE_RELAY_CONTEXT INNOSCALE_RELAY_OUTPUT
unset INNOSCALE_PERMISSIONS INNOSCALE_POLICIES
for name in ${!INNOSCALE_SEARCH_@} ${!TENCENT_WSA_@} ${!TENCENTCLOUD_@}; do unset "$name"; done

# Lockdown defaults. Each can be overridden by setting the variable explicitly.
# The model catalog is embedded in the binary; do not fetch it.
: "${OPENCODE_DISABLE_MODELS_FETCH:=1}"
# Ignore an opencode.json inside the workspace: it could add providers or relax permissions.
: "${OPENCODE_CONFIG_PROJECT_DISABLE:=1}"
# OpenCode serves models of its own that need no credential, from a public endpoint. The two policies in
# the configuration switch its provider off, and a session on one of them cannot run; but every list of
# models is built before the policies are taken up. Asked about a place for the first time, the server
# offers those models for a fifth of a second, half a second after it was asked, at its start and for
# every place asked for since; the official App, asking at that moment, takes one of them for its own and
# stays on it, its prompts failing with "Model unavailable" until the page is loaded anew (found in a
# browser run of the fourteenth round, measured in six starts of six). This is upstream's own switch
# against them: they are out of the catalog itself, and no list holds one at any moment.
: "${OPENCODE_DISABLE_FREE_MODELS:=1}"
# Claude Code's places, which upstream reads as configuration sources of their own: $HOME/.claude for
# skills, agents and commands, and CLAUDE.md beside them for instructions. Home belongs to uid 1000 --
# the agent's tools need a home to write in -- so those are the sandbox's to fill. Measured on
# v2.4.3-bio9: a SKILL.md written at $HOME/.claude/skills/<name>/SKILL.md was registered as a skill
# (the measured agent has no `skill` tool and was offered nothing new by it; the agent that has one
# would have been). Nothing here is a Claude Code deployment, so the whole compatibility is switched
# off. $HOME/.agents stays a source -- upstream has no switch for it -- and the README says what that
# leaves.
: "${OPENCODE_DISABLE_CLAUDE_CODE:=1}"
export OPENCODE_DISABLE_MODELS_FETCH OPENCODE_CONFIG_PROJECT_DISABLE OPENCODE_DISABLE_FREE_MODELS
export OPENCODE_DISABLE_CLAUDE_CODE

cors=()
origins=()
if [ -n "${INNOSCALE_CORS_ORIGINS:-}" ]; then
  # The server's flag takes one origin and is repeated (cli/src/commands/commands.ts): a list handed to
  # it as one value allows none of them, without a word.
  read -r -a origins <<< "${INNOSCALE_CORS_ORIGINS//,/ }"
  for origin in "${origins[@]}"; do cors+=(--cors "$origin"); done
fi

# Agent Sandbox's daemon, on request (start_envd above). A container started as root started it already,
# as root; one started as another user can only start it as that user, which answers AGS's health check
# and can start no command, and the line below says which.
envd="off"
if [ "${INNOSCALE_ENVD:-off}" = "on" ]; then
  start_envd
  envd="on port 49983 once the server answers, as uid $(id -u)"
elif [ -n "${INNOSCALE_ENVD_STARTED:-}" ]; then
  envd="on port 49983 once the server answers, as root"
fi
unset INNOSCALE_ENVD_STARTED

password="${server_password:+given by the Broker}"
password="${password:-made up by the server}"
listening="$INNOSCALE_HOSTNAME"
# An IPv6 address of any kind is written in brackets, as a URL writes it.
[[ "$listening" = *:* ]] && listening="[$listening]"
echo "innoscale-opencode: pin ${INNOSCALE_PIN:-unknown}, OpenCode ${OPENCODE_VERSION:-unknown}, listening on ${listening}:${PORT}, workspace ${INNOSCALE_WORKSPACE_DIR}, Relay ${relay_url}, tickets ${tickets}, password ${password}, model ${relay_model} with a context of ${relay_context} tokens and an output limit of ${relay_output}, provider lockdown ${lockdown}, CORS origins ${#origins[@]}, server user $(id -un) (uid $(id -u)), envd ${envd}"
harness_says="none ($INNOSCALE_BIO_CONFIG is not readable)"
if [ -r "$INNOSCALE_BIO_CONFIG" ]; then
  harness_says="$(printf 'v65-oc-qw4, %s model calls and %ss per question%s' \
    "$BIOAGENT_MAX_REQUESTS" "$BIOAGENT_TIME_LIMIT_S" "${bio_seeded:+, seeded $bio_seeded in the workspace}")"
fi
skills_says="none"
skills_dir="$(jq -r '.skills[0] // empty' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || true)"
if [ -n "$skills_dir" ] && [ -d "$skills_dir" ]; then
  skills_says="$(find "$skills_dir" -mindepth 2 -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l | tr -d ' ') in $skills_dir"
fi
if [ "$bio_search" = deepseek ]; then
  search_says="deepseek_search (the case-local relay at $DSH_SEARCH_BASE_URL)"
elif [ "$bio_search" = tencent ]; then
  search_says="web_search via tencent-wsa (env configured)"
else
  ws_provider="$(jq -r '.websearch.provider // "unset"' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || echo unset)"
  search_says="websearch via ${INNOSCALE_WEBSEARCH_PROVIDER:-$ws_provider} (OpenCode's own; keys present ${bio_search_keys:-none, which tinyfish does not need})"
fi
active_default_agent="${INNOSCALE_DEFAULT_AGENT:-}"
if [ -z "$active_default_agent" ] && [ -r "$INNOSCALE_BIO_CONFIG" ]; then
  active_default_agent="$(jq -r '.default_agent // "bioeval"' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || echo bioeval)"
fi
: "${active_default_agent:=bioeval}"
if [ "$active_default_agent" = "bioeval" ]; then
  agents_says="bioeval (default, no skills) and bioresearch (skills)"
elif [ "$active_default_agent" = "bioresearch" ]; then
  agents_says="bioeval (no skills) and bioresearch (default, skills)"
else
  agents_says="bioeval (no skills) and bioresearch (skills), default_agent ${active_default_agent}"
fi
echo "innoscale-opencode: harness ${harness_says}, skills ${skills_says}, agents ${agents_says}, reasoning effort ${INNOSCALE_RELAY_REASONING_EFFORT-high}, search ${search_says}, configuration ${bio_config_says}"
# The server takes its own working directory as the directory of a request that names none and of a
# session created without one (packages/server/src/location.ts, handlers/session.ts), and the
# perimeter admits the workspace and nothing above it: started in any other directory, every such
# request would be refused as outside the workspace, and a session made without a directory would be
# made outside it. The image names the workspace as its working directory, but a host that runs the
# launch command itself, as Agent Sandbox does, need not start it there, so it is entered here.
cd "$INNOSCALE_WORKSPACE_DIR" \
  || fail "cannot make $INNOSCALE_WORKSPACE_DIR the working directory, and the server takes its own as the directory of a request that names none"
exec opencode serve --hostname "$INNOSCALE_HOSTNAME" --port "$PORT" "${cors[@]}"
