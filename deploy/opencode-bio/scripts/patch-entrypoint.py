#!/usr/bin/env python3
"""HISTORICAL REFERENCE ONLY (v2.4.3-bio12..bio14 entrypoint patcher).

DO NOT re-run blindly against `entrypoint.bio17.sh`: `entrypoint.bio17.sh` is
already the complete, patched `v2.4.3-bio17` entrypoint (including Tencent WSA
credential isolation and root-owned config rendering). For building images, use
`scripts/build-bio-image.py` with `Dockerfile.bio17` / `Dockerfile.incremental.example`.

---
Original docstring:
Add the bio harness to the pin's entrypoint, without touching what it already guarantees.

The entrypoint of innoscale-opencode-runtime renders OpenCode's configuration from the Broker's
environment and keeps what the runtime user must not change in a document of root's. The harness is
added where that configuration is built, and nowhere else: the provider lockdown, the user handling,
the mounted-volume handling, Agent Sandbox's daemon and the perimeter all stay exactly as the pin
measured them.

Eight edits:

1. Where the harness lives, as variables a host can override.
2. `document own` merges the harness fragment, and the provider takes a request-body overlay for
   INNOSCALE_RELAY_REASONING_EFFORT. The image's own settings win on every key they share,
   so the Relay stays the one provider and the lockdown stays the last word: the fragment is the left
   operand of jq's recursive merge. The two ordered lists are concatenated rather than replaced --
   the harness's rules first, the Broker's and the lockdown's after them, because 2.4.3 lets the last
   matching rule decide. Only the runtime user's own document carries the harness; the document of
   root's keeps saying what it said.
3. The harness's own two files are copied into the workspace if they are not there. AGENTS.md tells
   the model to run `python bio_tools.py` in the session's working directory, and the workspace is
   usually a volume the Broker has just mounted. A copy already there is left alone.
4. The budget the plugins read, defaulted, which search the model gets, and the start line saying
   all of it.
5. The Relay's context window and reply limit default to the figures the four cases were measured at,
   1,000,000 and 8,192, instead of OpenCode's own defaults for an unknown model.
6. Root renders the runtime user's document too, in a directory of root's that the sandbox can read and
   not write, and OPENCODE_CONFIG_DIR names it: OpenCode then reads no directory the sandbox can write,
   so an AGENTS.md, a second document or an MCP server of its own is not configuration any more.
7. Which search the model gets is decided at the top of the script, because both documents are rendered
   from it and root renders its own before the old place of that decision.
8. Claude Code's compatibility is switched off: $HOME belongs to the runtime user, so $HOME/.claude is
   a configuration source the sandbox can write.

Run it from this directory; see build.sh.
"""

import pathlib
import sys

# --- 1. where the harness lives --------------------------------------------------------------------

ANCHOR_FAIL = """fail() {
  echo "innoscale-opencode: $*" >&2
  exit 64
}
"""

HARNESS_VARS = ANCHOR_FAIL + """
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
"""

# --- 2. the configuration document -----------------------------------------------------------------

ANCHOR_DOCUMENT = """document() {
  jq -n \\
    --arg model "$relay_model" \\
    --arg url "$relay_url" \\
    --rawfile key <(printf '%s' "$relay_key") \\
    --argjson context "$relay_context" \\
    --argjson output "$relay_output" \\
    --argjson permissions "$permissions" \\
    --argjson policies "$(if [ "$1" = own ] || [ -z "${2:-}" ]; then printf '%s' "$policies"; else printf '[]'; fi)" \\
    --argjson own "$([ "$1" = own ] && printf true || printf false)" \\
    '{
    providers: {
      innoscale: {
        name: "InnoScale",
        package: "@opencode/ai/providers/openai-compatible",
        settings: (if $own then { baseURL: $url, apiKey: $key } else { baseURL: $url } end),
        models: { ($model): { name: $model, limit: { context: $context, output: $output } } }
      }
    },
    share: "disabled",
    policies: ($policies + [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "innoscale", effect: "allow" }
    ])
  }
  + (if $own then { model: ("innoscale/" + $model), small_model: ("innoscale/" + $model) } else {} end)
  + (if $own and ($permissions | length) > 0 then { permissions: $permissions } else {} end)'
}
"""

DOCUMENT = """document() {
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
    harness="$(cat "$INNOSCALE_BIO_CONFIG")" \\
      || fail "cannot read $INNOSCALE_BIO_CONFIG, which INNOSCALE_BIO_CONFIG names"
    printf '%s' "$harness" | jq -e 'type == "object"' >/dev/null 2>&1 \\
      || fail "$INNOSCALE_BIO_CONFIG is not a JSON object: it is the harness's OpenCode configuration"
  fi
  jq -n \\
    --arg model "$relay_model" \\
    --arg url "$relay_url" \\
    --rawfile key <(printf '%s' "$relay_key") \\
    --argjson context "$relay_context" \\
    --argjson output "$relay_output" \\
    --argjson permissions "$permissions" \\
    --argjson policies "$(if [ "$1" = own ] || [ -z "${2:-}" ]; then printf '%s' "$policies"; else printf '[]'; fi)" \\
    --argjson own "$([ "$1" = own ] && printf true || printf false)" \\
    --argjson harness "$harness" \\
    --arg default_agent "${INNOSCALE_DEFAULT_AGENT:-}" \\
    --arg effort "${INNOSCALE_RELAY_REASONING_EFFORT-high}" \\
    --arg search "${bio_search:-websearch}" \\
    --arg wsprovider "${INNOSCALE_WEBSEARCH_PROVIDER:-}" \\
    --arg note "$INNOSCALE_BIO_HARNESS_DIR/search-note.md" \\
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
  # The harness tool `deepseek_search` speaks only to a case-local relay at
  # http://127.0.0.1:<port>/v1/tools and refuses every other address, so without one it is a tool that
  # cannot work: it is left out rather than offered and failing, and a note from this image tells the
  # model that `websearch`, which this image allows, is the search tool wherever AGENTS.md names
  # `deepseek_search`. No apostrophe may appear in this comment: it would end the jq program.
  | (if $search == "websearch" and ($harness | length) > 0 then
       del(.mcp.servers.deepseek)
       | .instructions = ((.instructions // []) + [$note])
     else . end)
  # Which of OpenCode own web search providers to use. The fragment pins the one that needs no
  # credential; a host with a key for another says so with INNOSCALE_WEBSEARCH_PROVIDER.
  | (if $wsprovider != "" and ($harness | length) > 0 then .websearch = { provider: $wsprovider } else . end)'
}
"""

# --- 3. the harness's files in the workspace, and 4. the budget -------------------------------------

ANCHOR_CONFIG_DIRECTORY = """config_directory="$XDG_CONFIG_HOME/opencode"
"""

SEED = """# The harness's own two files, where AGENTS.md tells the model to find them: it says to run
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

""" + ANCHOR_CONFIG_DIRECTORY

# --- 5. the Relay limits the cases were measured with ---------------------------------------------

ANCHOR_LIMITS = """  relay_context="${INNOSCALE_RELAY_CONTEXT:-200000}"
  relay_output="${INNOSCALE_RELAY_OUTPUT:-32000}"
"""

LIMITS = """  # InnoScale: the four showcase cases were measured with a 1,000,000-token window and an 8,192-token
  # reply limit -- the harness's own provider block said so, in a key 2.4.3 does not read -- so those
  # are this image's defaults in place of OpenCode's for a model it knows nothing about. A Broker that
  # passes its own values still decides.
  relay_context="${INNOSCALE_RELAY_CONTEXT:-1000000}"
  relay_output="${INNOSCALE_RELAY_OUTPUT:-8192}"
"""

# --- 4. the start line -----------------------------------------------------------------------------

ANCHOR_LOG = """envd ${envd}"
"""

# A line of its own, after the pin's. The pin's own smoke reads that line to the end and asserts on
# what it says there (three of its checks), so nothing may be appended to it.
LOG = """envd ${envd}"
harness_says="none ($INNOSCALE_BIO_CONFIG is not readable)"
if [ -r "$INNOSCALE_BIO_CONFIG" ]; then
  harness_says="$(printf 'v65-oc-qw4, %s model calls and %ss per question%s' \\
    "$BIOAGENT_MAX_REQUESTS" "$BIOAGENT_TIME_LIMIT_S" "${bio_seeded:+, seeded $bio_seeded in the workspace}")"
fi
skills_says="none"
skills_dir="$(jq -r '.skills[0] // empty' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || true)"
if [ -n "$skills_dir" ] && [ -d "$skills_dir" ]; then
  skills_says="$(find "$skills_dir" -mindepth 2 -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l | tr -d ' ') in $skills_dir"
fi
if [ "$bio_search" = deepseek ]; then
  search_says="deepseek_search (the case-local relay at $DSH_SEARCH_BASE_URL)"
else
  ws_provider="$(jq -r '.websearch.provider // "unset"' "$INNOSCALE_BIO_CONFIG" 2>/dev/null || echo unset)"
  search_says="websearch via ${INNOSCALE_WEBSEARCH_PROVIDER:-$ws_provider} (OpenCode's own; keys present ${bio_search_keys:-none, which tinyfish does not need})"
fi
echo "innoscale-opencode: harness ${harness_says}, skills ${skills_says}, agents bioeval (default, no skills) and bioresearch (skills), reasoning effort ${INNOSCALE_RELAY_REASONING_EFFORT-high}, search ${search_says}, configuration ${bio_config_says}"
"""

# --- 6. OpenCode's configuration directory, root's -------------------------------------------------

ANCHOR_HANDOFF = """  exec setpriv --reuid=1000 --regid=1000 --init-groups \\
    env -u INNOSCALE_ENVD $envd_started $kept_config $host_config HOME="$(getent passwd 1000 | cut -d: -f6)" \\
    USER="$runtime_user" LOGNAME="$runtime_user" "$0" "$handoff" "$@"
"""

USER_CONFIG = """  # OpenCode's own configuration directory, written here so that it is root's.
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
  if mkdir -p "$user_config_directory" 2>/dev/null \\
    && (umask 077 && document own > "$user_config_directory/opencode.json.new") 2>/dev/null \\
    && mv -f "$user_config_directory/opencode.json.new" "$user_config_directory/opencode.json" 2>/dev/null; then
    # Readable by the group of uid 1000, writable by root alone; the directory likewise, so that no
    # second document can be put beside it. Where the group cannot be set, readable by every account,
    # of which this image has root and the runtime user only -- as the pin does for its own document.
    { chgrp 1000 "$user_config_directory" "$user_config_directory/opencode.json" 2>/dev/null \\
      && chmod 0750 "$user_config_directory" && chmod 0640 "$user_config_directory/opencode.json"; } \\
      || { chmod 0755 "$user_config_directory" 2>/dev/null && chmod 0644 "$user_config_directory/opencode.json" 2>/dev/null; } \\
      || true
    # A document the server cannot read would leave it without the Relay, and one the sandbox can write
    # would be no better than the volume's: both are checked as the runtime user, here, where the old
    # arrangement is still there to fall back to.
    if setpriv --reuid=1000 --regid=1000 --init-groups \\
         sh -c '[ -r "$1/opencode.json" ] && [ ! -w "$1/opencode.json" ] && [ ! -w "$1" ]' \\
         innoscale "$user_config_directory" 2>/dev/null; then
      bio_user_config="INNOSCALE_BIO_USER_CONFIG=$user_config_directory"
    else
      rm -f "$user_config_directory/opencode.json"
    fi
  else
    rm -f "$user_config_directory/opencode.json.new" 2>/dev/null || true
  fi
""" + ANCHOR_HANDOFF.replace("$kept_config $host_config", "$kept_config $host_config $bio_user_config")

ANCHOR_CONFIG_WRITE = ANCHOR_CONFIG_DIRECTORY + """mkdir -p "$config_directory" 2>/dev/null \\
  || fail "cannot create $config_directory; mounted volumes must be writable by uid $(id -u)"
(umask 077 && document own > "$config_directory/opencode.json") \\
  || fail "cannot write OpenCode's configuration in $config_directory; mounted volumes must be writable by uid $(id -u)"
"""

CONFIG_WRITE = ANCHOR_CONFIG_DIRECTORY + """# Root rendered this document already, in a directory of its own (see the root phase above):
# OPENCODE_CONFIG_DIR names it, and then the directory the sandbox can write is no configuration of
# OpenCode's at all -- not a document of its own, not an AGENTS.md, not an agent, skill or MCP server.
# The document an earlier start left in the volume is removed: nothing reads it any more, and it holds
# the Relay key.
if [ -n "${INNOSCALE_BIO_USER_CONFIG:-}" ] \\
  && [ -r "$INNOSCALE_BIO_USER_CONFIG/opencode.json" ] \\
  && [ ! -w "$INNOSCALE_BIO_USER_CONFIG/opencode.json" ] && [ ! -w "$INNOSCALE_BIO_USER_CONFIG" ]; then
  rm -f "$config_directory/opencode.json" 2>/dev/null || true
  config_directory="$INNOSCALE_BIO_USER_CONFIG"
  export OPENCODE_CONFIG_DIR="$config_directory"
  bio_config_says="$config_directory/opencode.json, root's"
else
  mkdir -p "$config_directory" 2>/dev/null \\
    || fail "cannot create $config_directory; mounted volumes must be writable by uid $(id -u)"
  (umask 077 && document own > "$config_directory/opencode.json") \\
    || fail "cannot write OpenCode's configuration in $config_directory; mounted volumes must be writable by uid $(id -u)"
  bio_config_says="$config_directory/opencode.json, this user's own"
  echo "innoscale-opencode: warning: OpenCode's configuration directory is $config_directory, which uid $(id -u) can write, and the agent's shell runs as that uid: a second document beside this one, an AGENTS.md read into every system prompt, or an MCP server of its own is then the agent's to add, and only what root's document in /etc/opencode says cannot be changed. Start the container as root, whose entrypoint writes the document in a directory of its own instead" >&2
fi
unset INNOSCALE_BIO_USER_CONFIG
"""

# --- 8. the last config source the sandbox can write ------------------------------------------------

ANCHOR_LOCKDOWN = """export OPENCODE_DISABLE_MODELS_FETCH OPENCODE_CONFIG_PROJECT_DISABLE OPENCODE_DISABLE_FREE_MODELS
"""

LOCKDOWN = """# Claude Code's places, which upstream reads as configuration sources of their own: $HOME/.claude for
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
"""

EDITS = [
    (ANCHOR_FAIL, HARNESS_VARS),
    (ANCHOR_DOCUMENT, DOCUMENT),
    (ANCHOR_CONFIG_DIRECTORY, SEED),
    (ANCHOR_LIMITS, LIMITS),
    (ANCHOR_LOG, LOG),
    (ANCHOR_HANDOFF, USER_CONFIG),
    (ANCHOR_CONFIG_WRITE, CONFIG_WRITE),
    (ANCHOR_LOCKDOWN, LOCKDOWN),
]


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: patch-entrypoint.py <entrypoint.base.sh> <out.sh>", file=sys.stderr)
        return 2
    text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
    for old, new in EDITS:
        count = text.count(old)
        if count != 1:
            head = old.splitlines()[0] if old.splitlines() else old
            print(f"patch-entrypoint: {head!r}: expected 1 occurrence, found {count}", file=sys.stderr)
            print("The pin's entrypoint changed; re-read it and update this patch.", file=sys.stderr)
            return 1
        text = text.replace(old, new)
    out = pathlib.Path(sys.argv[2])
    out.write_text(text, encoding="utf-8")
    print(f"wrote {out} ({len(text.splitlines())} lines, {len(EDITS)} edits)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
