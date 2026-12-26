#!/bin/sh
# Runs as the sandbox user. Two things are checked: the skills this image
# changes are readable, and no skill carries a SCP Hub credential.
#
# The credential check is the point of the proxy work: a skill reaches the Hub
# through INNOSCALE_SCP_BASE_URL with the sandbox's own token, so a Hub host, a
# Hub key header or a SCP_HUB_API_KEY reappearing here means something put a
# shared secret back into the image.
# shellcheck disable=SC2086
set -eu
SKILLS=/opt/innoscale/skills

grep -q "ADMET-AI" $SKILLS/drugsda-admet/SKILL.md
grep -q "ADMETModel" $SKILLS/admet_druglikeness_report/SKILL.md

for pattern in "scp\.intern-ai\.org\.cn" "SCP-HUB-API-KEY" "SCP_HUB_API_KEY" "sk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"; do
    if grep -rqE "$pattern" $SKILLS/*/SKILL.md; then
        echo "a skill still carries '$pattern':" >&2
        grep -rlE "$pattern" $SKILLS/*/SKILL.md >&2
        exit 1
    fi
done
echo "no SCP Hub credential in any skill"

proxied=$(grep -rlF 'INNOSCALE_SCP_BASE_URL' $SKILLS/*/SKILL.md | wc -l)
[ "$proxied" -gt 100 ] || { echo "only $proxied skills use the proxy; expected the bundle" >&2; exit 1; }
echo "skills readable as $(id -un); $proxied skills call the Hub through the proxy"

grep -q "innoscale-admet" $SKILLS/toxicity_assessment/SKILL.md
# `su` does not give this user the PATH the sandbox entrypoint sets.
out="$(/opt/innoscale/bio-python/venv/bin/innoscale-admet "CCO" --only QED,LD50_Zhu 2>/dev/null)"
echo "$out" | grep -q '"LD50_Zhu"'
echo "$out" | grep -q '"log(1/(mol/kg))"'
grep -q "The task is the user's message" /opt/innoscale/bio-harness/AGENTS.md
