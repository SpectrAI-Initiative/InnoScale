#!/bin/sh
# Runs as the sandbox user: the skills this image changes must be readable, and
# every skill that calls the SCP Hub must carry the notice.
# shellcheck disable=SC2086
set -eu
grep -q "ADMET-AI" /opt/innoscale/skills/drugsda-admet/SKILL.md
grep -q "ADMETModel" /opt/innoscale/skills/admet_druglikeness_report/SKILL.md
! grep -q "scp-hub-unavailable" /opt/innoscale/skills/drugsda-admet/SKILL.md
marked=0
for file in /opt/innoscale/skills/*/SKILL.md; do
    case "$file" in */drugsda-admet/*|*/admet_druglikeness_report/*) continue ;; esac
    if grep -q "scp.intern-ai.org.cn" "$file"; then
        grep -q "scp-hub-unavailable" "$file" || { echo "no notice in $file" >&2; exit 1; }
        marked=$((marked + 1))
    fi
done
[ "$marked" -gt 0 ]
echo "skills readable as $(id -un); scp-hub notice in $marked skills"
grep -q "innoscale-admet" /opt/innoscale/skills/toxicity_assessment/SKILL.md
# `su` does not give this user the PATH the sandbox entrypoint sets.
out="$(/opt/innoscale/bio-python/venv/bin/innoscale-admet "CCO" --only QED,LD50_Zhu 2>/dev/null)"
echo "$out" | grep -q '"LD50_Zhu"'
echo "$out" | grep -q '"log(1/(mol/kg))"'
grep -q "The task is the user's message" /opt/innoscale/bio-harness/AGENTS.md
