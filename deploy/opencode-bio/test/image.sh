#!/usr/bin/env bash
# What the image holds, without starting the server: the pin's executable unchanged, the harness's
# Python complete, the plugins parseable, the skills and the cases there.
set -uo pipefail
image="${1:-innoscale-opencode-runtime:v2.4.3-bio10}"
docker="${DOCKER:-sudo -n docker}"

# The executable the pin delivered and the registry holds. If this differs, the image was not built
# from the delivered runtime and nothing else here means what it says.
PIN_BINARY_SHA256=7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109

$docker run --rm --entrypoint bash "$image" -lc '
set -uo pipefail
fail=0
ok()   { echo "ok   $*"; }
bad()  { echo "FAIL $*"; fail=$((fail + 1)); }

[ "$(sha256sum /usr/local/bin/opencode | cut -d" " -f1)" = "'"$PIN_BINARY_SHA256"'" ] \
  && ok "the OpenCode executable is the one the pin delivered" \
  || bad "the OpenCode executable is NOT the pin\x27s"

[ "$(command -v python)" = /opt/innoscale/bio-python/venv/bin/python ] \
  && ok "python is the harness\x27s ($(python -V 2>&1))" \
  || bad "python is $(command -v python), not the harness\x27s venv"

# Every third-party module bio_tools.py, the MCP server and the guard rails import, plus pandas, which
# AGENTS.md promises the model and the harness\x27s own requirements.txt leaves out.
python - <<"PY" >/dev/null 2>&1 && ok "every library the harness imports is installed" || bad "a library the harness imports is missing"
import Bio, PIL, certifi, docx, fitz, httpx, numpy, openpyxl, pandas, primer3, pyxlsb, scipy, xlrd
PY

python -c "import sys; sys.exit(0 if \"sitecustomize\" in sys.modules else 1)" \
  && ok "the harness\x27s Python guard rails load (sitecustomize)" \
  || bad "sitecustomize does not load; PYTHONPATH is $PYTHONPATH"

python -c "import imgfit" 2>/dev/null \
  && ok "the image scaler is importable (pylib/imgfit)" \
  || bad "imgfit is not importable"

cd /tmp && python /opt/innoscale/bio-harness/bio_tools.py playbook cloning 2>&1 | grep -q "Playbook: cloning" \
  && ok "bio_tools.py runs" || bad "bio_tools.py does not run"

plugins=$(ls -d /opt/innoscale/bio-harness/plugins/*/ 2>/dev/null | wc -l | tr -d " ")
[ "$plugins" = 8 ] && ok "all 8 plugins are in the image" || bad "$plugins plugin directories, expected 8"

# seq-options deletes its own directory when its path says it is a workspace copy; the image must not
# put it anywhere that matches.
case "$(ls -d /opt/innoscale/bio-harness/plugins)" in
  *.oc-plugins*) bad "the plugin path contains .oc-plugins; seq-options would delete itself" ;;
  *) ok "the plugin path is not a workspace copy, so no plugin removes itself" ;;
esac

skills=$(find /opt/innoscale/skills -mindepth 2 -maxdepth 2 -name SKILL.md 2>/dev/null | wc -l | tr -d " ")
[ "$skills" -ge 200 ] && ok "$skills skills are in the image" || bad "only $skills skills"

cases=$(ls -d /opt/innoscale/bio-cases/case-0*/ 2>/dev/null | wc -l | tr -d " ")
[ "$cases" = 4 ] && ok "all 4 showcase cases are in the image" || bad "$cases cases, expected 4"
for c in /opt/innoscale/bio-cases/case-0*/; do
  [ -f "$c/input/prompt.txt" ] || bad "$(basename "$c") has no input/prompt.txt"
done

# The harness configuration the entrypoint merges must be valid JSON, or no start would carry it.
python -c "import json; json.load(open(\"/opt/innoscale/bio-harness/harness-config.json\"))" \
  && ok "the harness configuration fragment is valid JSON" \
  || bad "the harness configuration fragment is not valid JSON"

[ -r /opt/innoscale/bio-harness/AGENTS.md ] && ok "the research method (AGENTS.md) is readable" || bad "AGENTS.md is missing"
[ -r /opt/innoscale/bio-harness/stage-case.py ] && ok "the case staging script is in the image" || bad "stage-case.py is missing"

# Nothing of the harness may be writable by the runtime user: the agent runs as uid 1000 and must not
# be able to rewrite the guard rails that bound it.
writable=$(find /opt/innoscale \( -type f -o -type d \) \( -user 1000 -o -perm -0002 \) 2>/dev/null | head -3)
[ -z "$writable" ] && ok "nothing under /opt/innoscale is writable by the runtime user" \
  || bad "the runtime user could rewrite: $writable"

echo
[ "$fail" -eq 0 ] && echo "the image holds what it should" || echo "$fail check(s) failed"
exit "$fail"
'
image_fail=$?

# The byte-code caches have to be IN the image. /opt/innoscale is read-only for the runtime user (just
# proven above), so a .pyc the build did not ship can never be written and every Python process
# re-compiles from source -- measured on the finished images, 1.05s against 1.75s for
# `import pandas, matplotlib.pyplot, Bio, numpy, scipy`. This cannot be folded into the run above:
# that one is root, and its own import checks byte-compile the tree as a side effect, which would hide
# exactly what this is looking for. Hence a fresh container, as the runtime user, with writing the
# cache switched off. v2.4.3-bio4 is the one image that fails it; see TEST-RESULTS.md.
pycs=$($docker run --rm --user 1000:1000 -e PYTHONDONTWRITEBYTECODE=1 --entrypoint /bin/sh "$image" \
  -c 'find /opt/innoscale/bio-python/venv -name "*.pyc" | wc -l' 2>/dev/null | tr -d " ")
if [ "${pycs:-0}" -ge 700 ]; then
  echo "ok   $pycs byte-code caches are in the image, so imports do not re-compile every time"
else
  echo "FAIL only $pycs byte-code caches, and /opt/innoscale is read-only, so they can never be"
  echo "     written: every Python process re-compiles (+0.7s). Known in v2.4.3-bio4."
  image_fail=$((image_fail + 1))
fi

# A chart with Chinese labels, as the runtime user, in a container of its own. The point is not that a
# font file exists: it is that matplotlib picks it up for the five ways a model actually writes such a
# chart and under every style sheet it ships, which depends on four keys in the venv's matplotlibrc
# and on the style sheets themselves as well as on the fonts. Every tag up to and including
# v2.4.3-bio5 fails all of it -- a Chinese title was a row of empty boxes -- and v2.4.3-bio6 fails
# the seven styles that set their own font family. The fresh container also proves the font list
# cache is not needed for any of it.
fonts=$($docker run --rm --user 1000:1000 --entrypoint /bin/sh "$image" -c '
exec /opt/innoscale/bio-python/venv/bin/python - <<"PY"
import contextlib, io, os, warnings
import matplotlib
matplotlib.use("Agg")
from matplotlib import font_manager
import matplotlib.pyplot as plt

problems = []
families = {f.name for f in font_manager.fontManager.ttflist}
for needed in ("Noto Sans CJK SC", "Noto Serif CJK SC", "Noto Sans Mono CJK SC",
               "WenQuanYi Micro Hei", "Droid Sans Fallback"):
    if needed not in families:
        problems.append(f"matplotlib does not see {needed}")
family = matplotlib.rcParams["font.family"]
if family[:1] != ["DejaVu Sans"]:
    problems.append(f"the first default family is {family[:1]}, not DejaVu Sans, so Latin output moved")
cache = matplotlib.get_cachedir()
if cache.startswith("/data"):
    problems.append(f"the font list is cached in the data volume ({cache}), where it outlives the image")
# Five ways a model writes a Chinese chart, and all five have to come out with every glyph. The
# first is the one that matters most (no font code at all); the others are what the four rc keys are
# for -- a run that only checks the first would have shipped the monospace key unset, as one did.
def render(tag, setup=None, allow_noise=False):
    matplotlib.rcdefaults()
    matplotlib.use("Agg")
    if setup:
        setup()
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr), warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        figure, axes = plt.subplots(figsize=(3.2, 2.2), dpi=90)
        axes.plot([1, 2, 3], [-1, 2, 3], marker="o", label="野生型")
        axes.set_title("基因表达量 ΔΔCt (n=3)")
        axes.set_xlabel("样本编号")
        axes.legend()
        figure.tight_layout()
        figure.savefig("/tmp/cjk.png")
        plt.close(figure)
        missing = [str(w.message) for w in caught if "missing from font" in str(w.message)]
    noise = [l for l in stderr.getvalue().splitlines() if "findfont" in l]
    if missing:
        problems.append(f"{tag}: {len(missing)} glyph(s) missing ({missing[0]})")
    if noise and not allow_noise:
        problems.append(f"{tag}: {len(noise)} findfont line(s) at the model ({noise[0]})")

render("no font code")
render("font.sans-serif=[SimHei]", lambda: matplotlib.rcParams.update({"font.sans-serif": ["SimHei"]}))
render("family=sans-serif", lambda: matplotlib.rcParams.update(
    {"font.family": "sans-serif", "font.sans-serif": ["SimHei", "Noto Sans CJK SC", "DejaVu Sans"]}))
render("family=serif", lambda: matplotlib.rcParams.update({"font.family": "serif"}))
render("family=monospace", lambda: matplotlib.rcParams.update({"font.family": "monospace"}))
# The two put together, which is the recipe a Chinese matplotlib page actually gives: a style first,
# then font.sans-serif = ["SimHei"]. That names a font this image does not have, so matplotlib prints
# `findfont: Generic family 'sans-serif' not found` per text run whatever we do (bio6 prints it too);
# what has to be true is that the glyphs still come out, which on bio6 they do not.
render("style+font.sans-serif=[SimHei]",
       lambda: (plt.style.use("seaborn-v0_8-whitegrid"),
                matplotlib.rcParams.update({"font.sans-serif": ["SimHei"]})),
       allow_noise=True)
# And every style sheet, because `plt.style.use("seaborn-v0_8-whitegrid")` is a common way to open a
# research figure and seven of them set a Latin-only font family of their own.
for style in plt.style.available:
    render(f"style={style}", (lambda s: lambda: plt.style.use(s))(style))
print("; ".join(problems) if problems else
      f"ok {len(families)} families, 6 ways to write it, {len(plt.style.available)} styles, cache {cache}")
PY
' 2>/dev/null)
case "$fonts" in
  ok*) echo "ok   a chart with Chinese labels renders with no missing glyph ($fonts)" ;;
  *)   echo "FAIL Chinese chart labels: ${fonts:-the check did not run}"
       echo "     Known in every tag up to v2.4.3-bio5, and for the style sheets up to v2.4.3-bio6;"
       echo "     see TEST-RESULTS.md."
       image_fail=$((image_fail + 1)) ;;
esac

# Which bio tag this image claims to be. Nothing passed BIO_TAG to the build until v2.4.3-bio7, so
# every image from bio1 to bio6 labels itself v2.4.3-bio1; a label that cannot be trusted is worse
# than no label. An image referred to by digest has no tag to compare against -- pass the tag it was
# pushed under in BIO_TAG_EXPECT to check it there too.
want_tag="${BIO_TAG_EXPECT:-${image##*:}}"
got_tag=$($docker image inspect "$image" --format '{{index .Config.Labels "ai.innoscale.opencode.bio-tag"}}' 2>/dev/null)
case "$want_tag" in
  v2.4.3-bio*)
    if [ "$got_tag" = "$want_tag" ]; then
      echo "ok   the image says which bio tag it is ($got_tag)"
    else
      echo "FAIL the image labels itself ${got_tag:-nothing}, but this is $want_tag"
      image_fail=$((image_fail + 1))
    fi ;;
  *) echo "ok   referred to by digest; set BIO_TAG_EXPECT to check the bio-tag label too" ;;
esac

exit "$image_fail"
