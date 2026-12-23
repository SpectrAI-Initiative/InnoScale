#!/usr/bin/env python3
"""HISTORICAL REFERENCE ONLY (v2.4.3-bio12..bio14 conversion script).

DO NOT re-run blindly against `resource/bio-harness/` on `v2.4.3-bio17+`:
`resource/bio-harness/harness-config.json` is already maintained in OpenCode 2.4.3
format (including Tencent WSA `mcp.servers.web`). For building images, use
`scripts/build-bio-image.py` with `Dockerfile.bio17` / `Dockerfile.incremental.example`.

---
Original docstring:
Turn the bio harness's opencode.json into the fragment the image's entrypoint merges.

The harness was written for OpenCode 2.1.4 and dropped into a benchmark workspace; the image runs
OpenCode 2.4.3 and mounts the workspace from elsewhere. Three kinds of difference, and this script is
the whole of them:

1. Keys the image owns. The entrypoint renders the provider, the model and the provider lockdown from
   the Broker's environment, and `OPENCODE_CONFIG_PROJECT_DISABLE=1` makes the server ignore any
   opencode.json inside the workspace. The harness's own `provider`, `model` and `small_model` are
   dropped and the Relay stays the one provider in use.

2. Keys 2.4.3 spells differently. 2.4.3 validates its configuration and drops what does not fit
   WITHOUT A WORD, so a 2.1.4 key is not an error, it is silence -- the setting simply never applies.
   Three of the harness's keys are of that kind:
     * `permission` (a map) is `permissions` (an ordered ruleset);
     * `snapshot` is `snapshots`;
     * `tools` has no 2.4.3 equivalent. Half its intent -- no `codesearch` -- is carried by the
       `policies` entry denying `codesearch:*` and by each agent's own permissions. The other half,
       no `websearch`, is deliberately reversed in this image: see point 5. It is dropped.
     * `permission` (a map) would be `permissions` (an ordered ruleset). It is dropped, NOT translated,
       and the reason matters. Its first entry is `"*": "allow"`, so as a global ruleset it would allow
       every action to every agent in the image -- the ones the harness never used included, such as
       the Build and Plan agents upstream brings of its own, whose approval cards (requirement F7)
       would then never be shown. The three agents the harness does use restate every deny of that map
       in their own `permissions` (asserted below), so dropping it changes nothing for them and leaves
       the pin's own behaviour standing for everything else. It is also what the harness's file would
       do on 2.4.3 unchanged, since 2.4.3 does not know the key.
   Every key that survives is checked against 2.4.3's own list below, so that a future harness key
   this script has not been taught fails the build instead of going quiet.

3. Paths. `/workspace` and `/data` are mount points: anything baked there is hidden the moment a host
   mounts a volume over it. Every path the fragment names is absolute, under /opt/innoscale.

5. Search. The harness searched through a case-local relay of the measurement's own
   (`deepseek_search`, an MCP server that only talks to http://127.0.0.1:<port>/v1/tools), and denied
   OpenCode's `websearch` because the benchmark forbade general web search. This image is for a demo,
   not for the benchmark, and the owner asked for OpenCode's own search instead: the `websearch`
   action is allowed, and `websearch` is pre-selected with `random` so the tool never asks through a
   form -- nothing can answer a form in a sandbox, and `question` is denied in any case. A provider is
   whichever of OpenCode's five (tavily, exa, firecrawl, parallel, tinyfish) has its API key in the
   container's environment. The harness's own `search-guard` plugin covers this tool unchanged: its
   test is /(?:deepseek_search|web_?search|search_web)/i.

4. What 2.4.3 added. It offers fourteen built-in tools 2.1.4 did not have, and the recorded runs were
   measured with nine tools in front of the model; two wildcard deny rules per agent take the added
   ones away again (see NOT_THE_HARNESS_TOOLS). The harness's 30-minute provider timeouts, dropped
   with the rest of its `provider` block, are put back under `providers` (see RELAY_TIMEOUT_MS).

And one deliberate change of behaviour, which the image is for: the harness denies the `skill` action
globally *and* inside both of its agents. The global deny is dropped and the two agents keep their
own, so `bioeval` and `verifier` behave exactly as they were measured, while the added `bioresearch`
agent can call the skills the image carries.

Run it from this directory with the harness tree as the argument; see build.sh.
"""

import json
import pathlib
import sys

HARNESS_DIR = "/opt/innoscale/bio-harness"
SKILLS_DIR = "/opt/innoscale/skills"

# Keys the image renders itself, from the Broker's environment (point 1 above).
DROP = {"$schema", "provider", "model", "small_model", "autoupdate", "share"}

# No 2.4.3 spelling, or one whose meaning would reach further than the harness ever did (point 2).
DROP_NO_EQUIVALENT = {"tools", "permission"}

# Renames between the harness's 2.1.4 schema and 2.4.3's.
RENAME = {"snapshot": "snapshots"}

# OpenCode 2.4.3 brings built-in tools 2.1.4 never had, and offers them to every agent: five
# `automation_*` (scheduled runs) and nine `opencode_*` (session renaming and moving, git worktrees,
# the model catalogue, MCP resource listing). The harness could not disable what did not exist, and the
# recorded runs were measured with exactly nine tools in front of the model -- deepseek_search, edit,
# glob, grep, read, shell, subagent, webfetch, write -- which is also the nine budget-guard removed
# when it closed case-04. A tool is left out of the list when every resource of its permission action
# is denied (packages/core/src/tool.ts), and rule actions take wildcards, so two rules per agent put
# the surface back. They are per agent, so the pin's own agents keep everything they had.
#
# One tool stays: `opencode_worktree_remove` declares `permission: "edit"`, so it cannot be denied
# without denying `write` and `edit` with it. The workspace is not a git repository, so it fails if it
# is ever called.
NOT_THE_HARNESS_TOOLS = ("automation_*", "opencode_*")

# OpenCode's own web search, pre-selected (point 5). A selection, any selection, is what keeps the tool
# from asking the user through a form that nothing in a sandbox can answer. The provider is pinned
# rather than left to `random`, because OpenCode registers all five of its providers whether or not a
# credential exists for them, so `random` would sometimes pick one that answers 401. `tinyfish` is the
# one that works with no credential at all: with no key it sends X-TinyFish-Access-Mode: keyless to
# https://agent.tinyfish.ai/mcp (packages/core/src/plugin/websearch/tinyfish.ts), which is measured to
# answer real results from this sandbox. INNOSCALE_WEBSEARCH_PROVIDER changes it at run time, for a
# host that has a key for tavily, exa, firecrawl or parallel.
WEBSEARCH = {"provider": "tinyfish"}

# Every key 2.4.3 accepts inside an agent: packages/schema/src/config/agent.ts of the vendored tree.
V243_AGENT_KEYS = {
    "model", "request", "system", "description", "mode", "hidden", "color", "steps", "disabled",
    "permissions",
}

# The harness asked its provider for 30-minute timeouts, in a key 2.4.3 spells the same way but under
# `providers`. 2.4.3's own defaults are 5 minutes to the first header and 15 minutes between chunks
# (packages/core/src/provider.ts), which is less than a reasoning model on a long context can take.
# The entrypoint renders the rest of the provider and wins on every key it sets, so this adds only
# the two timeouts.
RELAY_TIMEOUT_MS = 1_800_000

# Every top-level key OpenCode 2.4.3 accepts: packages/schema/src/config.ts of the vendored tree.
# Anything the fragment would carry that is not here would be dropped in silence, so it fails instead.
V243_KEYS = {
    "agents", "automations", "commands", "compaction", "default_agent", "enterprise", "experimental",
    "formatter", "identifier", "info", "instructions", "lsp", "mcp", "media", "model", "path",
    "permissions", "plugins", "policies", "providers", "references", "schema", "share", "shell",
    "skills", "snapshots", "timezone", "tool_output", "type", "update", "username", "warming",
    "watcher", "websearch", "worktree",
}


def main() -> int:
    if len(sys.argv) != 3:
        print("usage: make-harness-config.py <harness-dir> <out.json>", file=sys.stderr)
        return 2
    harness = pathlib.Path(sys.argv[1])
    out = pathlib.Path(sys.argv[2])
    config = json.loads((harness / "opencode.json").read_text(encoding="utf-8"))

    fragment = {}
    for key, value in config.items():
        if key in DROP or key in DROP_NO_EQUIVALENT:
            continue
        fragment[RENAME.get(key, key)] = value

    # The plugins keep their options exactly as they were measured; only where they are read from
    # changes. The path must not contain ".oc-plugins": seq-options deletes its own directory when
    # BIOAGENT_SEQ_OPTIONS is not 1 and its path says it is a workspace copy, which would empty the
    # image's own plugin directory on the first start without that variable.
    plugins = []
    for entry in fragment.get("plugins", []):
        name = entry["package"].rsplit("/", 1)[-1]
        package = f"{HARNESS_DIR}/plugins/{name}"
        if ".oc-plugins" in package:
            raise SystemExit("plugin path must not contain .oc-plugins: seq-options would delete it")
        plugins.append({**entry, "package": package})
    if not any(p["package"].endswith("/sync-subagent") for p in plugins):
        plugins.append({"package": f"{HARNESS_DIR}/plugins/sync-subagent"})
    fragment["plugins"] = plugins

    # The research method and answer protocol. Relative, it would be looked for in the workspace,
    # which is a fresh mount.
    fragment["instructions"] = [f"{HARNESS_DIR}/AGENTS.md"]

    # The literature and web search MCP server, by absolute path for the same reason. `-I` keeps it
    # isolated from PYTHONPATH, as the harness had it; the venv on PATH is what gives it its imports.
    servers = fragment.get("mcp", {}).get("servers", {})
    if "deepseek" in servers:
        servers["deepseek"]["command"] = [
            "python3", "-I", "-B", f"{HARNESS_DIR}/deepseek_search_mcp.py",
        ]

    # Where the image's skills live. The server reads SKILL.md itself, and the agent's `read` and
    # `shell` reach them: the pin's perimeter patches confine the HTTP file routes and attachments,
    # not the tools. Baked outside the workspace, they survive a mounted volume and leave no
    # untracked files in the checkout the Broker mounts.
    fragment["skills"] = [SKILLS_DIR]

    # Dropping the global map is only safe while the agents that were measured carry its denies
    # themselves. That is checked here, against the map as the harness actually wrote it, so a harness
    # that stops restating them fails the build rather than quietly widening what an agent may do.
    agents = fragment["agents"]
    global_denies = {
        action for action, effect in (config.get("permission") or {}).items() if effect == "deny"
    }
    for name in ("bioeval", "verifier"):
        own = {
            rule["action"]
            for rule in agents[name]["permissions"]
            if rule["resource"] == "*" and rule["effect"] == "deny"
        }
        # `websearch` is the one deny this image lifts on purpose (point 5), so it is not required.
        missing = sorted(global_denies - own - {"websearch"})
        if missing:
            raise SystemExit(
                f"{name} does not restate the global denies {missing}, which this script drops;"
                " add them to the agent, or translate the global map instead"
            )
    if "skill" not in global_denies:
        raise SystemExit("the harness no longer denies `skill` globally; re-read what this script assumes")

    # The agent for everything that is not a benchmark run: the same research method and tools, with
    # the image's skills callable. `subagent` stays denied but for the blind `verifier`, so that a new
    # primary session is never a subagent's (budget-guard tells them apart by that). Without a rule an
    # action's effect is "ask", which nothing can answer in a sandbox, so the allow is explicit.
    base = agents["bioeval"]
    agents["bioresearch"] = {
        "mode": "primary",
        "steps": base["steps"],
        "description": "Scientific research with the InnoScale skills callable (not benchmark parity)",
        "system": base["system"] + (
            "\n\n# Skills\n"
            "- The InnoScale skill library is available through the `skill` tool. A skill is a short "
            "procedure with its own files; load the one that matches the task before working by hand, "
            "and read its files from the base directory it names.\n"
            "- A skill that says `python3 .skills/<name>/scripts/<script>.py` means its copy in this "
            "image: the workspace carries `.skills` as a link to the baked library, so the command "
            "works as written, and `/opt/innoscale/skills/<name>/` is the same path spelled out.\n"
            "- Chinese text in a figure needs no font code: the image carries Noto Sans CJK SC, Noto "
            "Serif CJK SC, WenQuanYi Micro Hei and Droid Sans Fallback, and matplotlib's defaults "
            "already fall back to them. SimHei and Microsoft YaHei are not here, and naming one leaves "
            "every Chinese label an empty box; a style sheet (seaborn's among them) replaces the font "
            "list, so after `plt.style.use(...)` set `rcParams[\"font.family\"] = [\"DejaVu Sans\", "
            "\"Noto Sans CJK SC\"]` again.\n"
        ),
        "permissions": [
            rule for rule in base["permissions"]
            if not (rule["action"] == "skill" and rule["resource"] == "*")
        ] + [{"action": "skill", "resource": "*", "effect": "allow"}],
    }

    # OpenCode's own search, in place of the case-local relay the measurement used (point 5).
    fragment["websearch"] = WEBSEARCH
    for name in ("bioeval", "verifier", "bioresearch"):
        agents[name]["permissions"] = [
            rule for rule in agents[name]["permissions"]
            if not (rule["action"] == "websearch" and rule["effect"] == "deny")
        ]
        if any(rule["action"] == "websearch" and rule["effect"] == "deny" for rule in agents[name]["permissions"]):
            raise SystemExit(f"{name} still denies websearch")

    # Back to the nine tools the runs were measured with, agent by agent.
    for name in ("bioeval", "verifier", "bioresearch"):
        agents[name]["permissions"] = agents[name]["permissions"] + [
            {"action": pattern, "resource": "*", "effect": "deny"} for pattern in NOT_THE_HARNESS_TOOLS
        ]
        rules = {(rule["action"], rule["resource"], rule["effect"]) for rule in agents[name]["permissions"]}
        for pattern in NOT_THE_HARNESS_TOOLS:
            if (pattern, "*", "deny") not in rules:
                raise SystemExit(f"{name} does not deny {pattern}")

    # The two timeouts, and nothing else about the provider: the image renders the rest.
    fragment["providers"] = {
        "innoscale": {"settings": {"headerTimeout": RELAY_TIMEOUT_MS, "chunkTimeout": RELAY_TIMEOUT_MS}}
    }

    # An agent key 2.4.3 does not know would be dropped in silence, exactly like a top-level one.
    for name, agent in agents.items():
        stray = sorted(set(agent) - V243_AGENT_KEYS)
        if stray:
            raise SystemExit(
                f"agent {name} carries keys OpenCode 2.4.3 does not know, which it would drop in"
                f" silence: {', '.join(stray)}"
            )

    unknown = sorted(set(fragment) - V243_KEYS)
    if unknown:
        raise SystemExit(
            "these keys are not OpenCode 2.4.3 configuration and would be dropped in silence: "
            + ", ".join(unknown)
            + "\nTeach this script their 2.4.3 spelling, or drop them on purpose."
        )

    out.write_text(json.dumps(fragment, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"wrote {out} ({out.stat().st_size} bytes)")
    print("  keys:    " + ", ".join(sorted(fragment)))
    print("  dropped: permission (each measured agent restates its denies), tools, provider, model")
    print("  denied:  " + ", ".join(NOT_THE_HARNESS_TOOLS) + " in every harness agent (2.4.3's own additions)")
    print(f"  search:  websearch allowed and pre-selected ({WEBSEARCH['provider']}); the harness's own deny lifted")
    print(f"  timeouts: headerTimeout and chunkTimeout {RELAY_TIMEOUT_MS} ms on the Relay provider")
    print("  agents:  " + ", ".join(sorted(agents)))
    print("  plugins: " + ", ".join(p["package"].rsplit("/", 1)[-1] for p in plugins))
    print("  skills:  " + ", ".join(fragment["skills"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
