#!/usr/bin/env bash
# The bio software this image carries beyond the harness's own Python libraries, installed at build
# time and verified here, so a missing one fails the build instead of a question.
#
# Two kinds of thing, and the reasons are different:
#
# 1. Command-line tools (apt, Ubuntu 24.04's own packages). The harness computes with Biopython and
#    primer3-py and reaches NCBI/Ensembl/UniProt over HTTP; it carries no local aligner, no local
#    BLAST, nothing for reads or intervals. These are the standard ones, and they are what a research
#    question beyond the representative cases is likely to reach for.
#
# 2. Python packages the image's own skills need. Of the 229 skills baked in, about 200 open with
#    `from mcp import ClientSession` or `from fastmcp import Client` -- the MCP client libraries --
#    and the scholar-ppt-cn skill writes PPTX. None of the three was installed, so that example code
#    raised ImportError. rdkit is here as the cheminformatics toolkit the molecular skills imply.
#
# Deliberately NOT installed:
#   pyDOE    the experimental-design skill ships its own zero-dependency pydoe.py; its SKILL.md says so
#   seqkit   not in Ubuntu's archive, and seqtk covers the common FASTA/FASTQ work
#   FastQC, SPAdes, PyMOL, GROMACS, TeX Live: each is hundreds of MB to GBs; this stays light
#
# The model is NOT told any of this: AGENTS.md and the agents' tool lists are untouched, so the
# evaluation cases see exactly the prompt they were measured with. A question that runs `blastp` or
# `samtools` from `shell` finds it; nothing suggests it should.
#
# BIO_SOFTWARE_PART does one part, so the build can make each an image layer of its own:
#
#   cli         the command-line tools
#   py-clients  the MCP client libraries and python-pptx
#   py-chem     rdkit
#   py-cloning  pydna (constrained to existing venv versions)
#   fonts       the CJK fonts a Chinese chart needs, and matplotlib's default font list (see below)
#   styles      the CJK families appended to the style sheets that override that list (see below)
#   pycache     byte-compile whatever in the venv is still missing its .pyc (see below)
#   (unset)     all of it
#
# The reason for the split is the registry these images go to: it answered the finishing PUT of a
# 203 MiB blob with 502 Bad Gateway twice -- that is where it verifies the whole blob's digest. The
# measured limit is softer than it first looked: a 110.7 MiB layer went up first try, while a 29.4 MiB
# one came back with a bare EOF and then succeeded on an unchanged retry. So ~200 MiB is refused, below
# that is merely flaky, and the answer to a failure is to re-run the push before re-splitting.
set -euo pipefail

VENV="${VENV:-/opt/innoscale/bio-python/venv}"
PIP_INDEX_URL="${PIP_INDEX_URL:-https://pypi.tuna.tsinghua.edu.cn/simple}"
PART="${BIO_SOFTWARE_PART:-all}"

CLI_PACKAGES=(
  ncbi-blast+   # blastn, blastp, makeblastdb, … (no databases: those are tens of GB, and the
                # harness reaches NCBI over HTTP for anything it cannot compute locally)
  hmmer         # hmmbuild, hmmsearch, hmmscan, jackhmmer
  mafft muscle clustalo   # multiple alignment
  fasttree      # approximate maximum-likelihood trees
  emboss        # needle, water, transeq, revseq, infoseq, … ~200 small sequence utilities
  seqtk         # FASTA/FASTQ subseq, sample, comp
  primer3       # the CLI beside the primer3-py the harness already uses
  samtools bcftools tabix # SAM/BAM/CRAM, VCF/BCF, indexed access
  bedtools      # interval arithmetic
  bwa minimap2  # short- and long-read mapping
  fastp         # read QC and trimming
)
PYTHON_CLIENTS=(mcp fastmcp python-pptx)
PYTHON_CHEM=(rdkit)
PYTHON_CLONING=(pydna)

wants() {  # wants <part> -- true when this run covers it
  [ "$PART" = all ] || [ "$PART" = "$1" ]
}

if wants cli; then
  echo "== apt: ${#CLI_PACKAGES[@]} command-line tools"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y --no-install-recommends "${CLI_PACKAGES[@]}"
  apt-get clean
  rm -rf /var/lib/apt/lists/*
  # EMBOSS ships 450 MB of reference data its sequence programs never read: an indexed copy of the
  # NCBI taxonomy (152 MB), the OBO ontologies (61 MB) and the indexes built over them (234 MB), which
  # back `taxget` and `ontoget`. What `needle`, `water`, `transeq`, `revseq`, `infoseq` and `seqret`
  # need is the scoring matrices and codon tables, a few hundred KB, and those stay. Keeping the data
  # would make this layer 626 MB, and the registry refuses large blobs.
  rm -rf /usr/share/EMBOSS/index \
         /usr/share/EMBOSS/data/TAXONOMY \
         /usr/share/EMBOSS/data/OBO \
         /usr/share/doc/* /usr/share/man/*
fi

if wants py-clients; then
  echo "== pip: ${PYTHON_CLIENTS[*]}"
  "$VENV/bin/pip" install --no-cache-dir --index-url "$PIP_INDEX_URL" "${PYTHON_CLIENTS[@]}"
fi

if wants py-chem; then
  echo "== pip: ${PYTHON_CHEM[*]}"
  "$VENV/bin/pip" install --no-cache-dir --index-url "$PIP_INDEX_URL" "${PYTHON_CHEM[@]}"
fi

if wants py-cloning; then
  echo "== pip: ${PYTHON_CLONING[*]} (constrained to existing venv versions)"
  "$VENV/bin/pip" freeze > /tmp/bio-venv-constraints.txt
  "$VENV/bin/pip" install --no-cache-dir --index-url "$PIP_INDEX_URL" -c /tmp/bio-venv-constraints.txt "${PYTHON_CLONING[@]}"
  rm -f /tmp/bio-venv-constraints.txt
fi

# A Chinese chart was a row of empty boxes. The image carries matplotlib and 229 skills, and
# research-figure (科研绘图) says in so many words: "For CJK, apply the chart font setup from your
# system prompt" -- a deployment is expected to provide one. This image provided neither a CJK font
# nor the setup, so every 中文 title, axis label and legend entry rendered as tofu, with one
# "Glyph ... missing from font(s) DejaVu Sans" warning per character. Measured on v2.4.3-bio5.
#
# What is installed and why:
#   fonts-noto-cjk        Noto Sans CJK SC (+TC/JP/KR/Mono) and Noto Serif CJK SC. "Noto Sans CJK SC"
#                         is the family name a model is most likely to name itself, and the one the
#                         scholar-ppt-cn skill lists first among its CJK fallbacks.
#   fonts-wqy-microhei    WenQuanYi Micro Hei, the other name Linux matplotlib recipes name.
#   fonts-droid-fallback  Droid Sans Fallback, a plain .ttf last resort for glyphs the others lack.
# NotoSerifCJK-Bold is removed: 27 MB for a weight a chart does not need. What is kept is 75 MB, and
# the registry's limit is on the single blob, which is why this is a layer of its own.
#
# Then the default font list, which is the part that is easy to get wrong. matplotlib resolves a
# generic family ("sans-serif") to the FIRST family in the corresponding list that exists, with no
# per-glyph fallback; it only falls back glyph by glyph when `font.family` itself names several real
# families. So:
#   font.family       DejaVu Sans first (Latin output stays byte-identical to bio5 -- checked), then
#                     the CJK families, which is what makes a missing glyph fall back instead of tofu.
#   font.sans-serif   Noto Sans CJK SC first, for code that sets font.family="sans-serif" (a style
#                     sheet does): that path gets one font, so it has to be the one with the glyphs.
#   font.serif        Noto Serif CJK SC first, same reason.
#   font.monospace    Noto Sans Mono CJK SC first, same reason.
# Measured afterwards: a chart with Chinese labels renders with no missing glyph, whether the model
# writes no font code at all, sets font.sans-serif=["SimHei"] (the usual recipe -- the family does not
# exist here, and the default font.family list still carries the glyphs), names "Noto Sans CJK SC",
# or asks for serif or monospace. Two cases still cannot work: font.family="SimHei" alone, and a
# seaborn style sheet, which replaces both keys with its own Latin-only list.
#
# MPLCONFIGDIR is set to /tmp in the Dockerfile, not left at its default under XDG_CACHE_HOME: that
# default is the mounted data volume, where matplotlib's font list would be cached once and then kept
# across an image upgrade -- a new font would be invisible for the life of the volume.
if wants fonts; then
  echo "== apt: the CJK fonts a Chinese chart needs"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y --no-install-recommends fonts-noto-cjk fonts-wqy-microhei fonts-droid-fallback
  apt-get clean
  rm -rf /var/lib/apt/lists/*
  rm -f /usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc
  echo "   $(find /usr/share/fonts -type f | wc -l) font files, $(du -sx --block-size=1M /usr/share/fonts | cut -f1) MB"

  echo "== matplotlib's default font list"
  "$VENV/bin/python" - <<'PYTHON'
import pathlib
import matplotlib

rc = pathlib.Path(matplotlib.__file__).parent / "mpl-data" / "matplotlibrc"
text = rc.read_text(encoding="utf-8")
# The stock lines are commented out, and matplotlib strips one leading "#" when it reads this file for
# its defaults: each is replaced in place, so there is exactly one of each key and no new comment.
edits = [
    ("#font.family:  sans-serif",
     "font.family:  DejaVu Sans, Noto Sans CJK SC, WenQuanYi Micro Hei, Droid Sans Fallback"),
    ("#font.serif:      DejaVu Serif, Bitstream Vera Serif,",
     "font.serif:      Noto Serif CJK SC, DejaVu Serif, Bitstream Vera Serif,"),
    ("#font.sans-serif: DejaVu Sans, Bitstream Vera Sans,",
     "font.sans-serif: Noto Sans CJK SC, DejaVu Sans, WenQuanYi Micro Hei, Droid Sans Fallback, Bitstream Vera Sans,"),
    ("#font.monospace:  DejaVu Sans Mono, Bitstream Vera Sans Mono,",
     "font.monospace:  Noto Sans Mono CJK SC, DejaVu Sans Mono, Bitstream Vera Sans Mono,"),
]
for old, new in edits:
    if text.count(old) != 1:
        raise SystemExit(f"bio software: {rc} no longer has exactly one {old!r} ({text.count(old)}); "
                         "matplotlib changed its stock file and this edit has to be re-read")
    text = text.replace(old, new, 1)
rc.write_text(text, encoding="utf-8")
print(f"   rewrote four font keys in {rc}")
PYTHON

  # A font list cached before these fonts existed would hide them. The build's own import checks run as
  # root and leave one behind; nothing reads it at run time, but it has no business in the image.
  rm -rf /root/.cache/matplotlib /home/opencode/.cache/matplotlib
  install -d -m 1777 /tmp/.matplotlib

  echo "== checking a Chinese chart really renders"
  # As the runtime user, with the runtime's own MPLCONFIGDIR: what the model will do.
  su -s /bin/sh opencode -c "MPLCONFIGDIR=/tmp/.matplotlib MPLBACKEND=Agg '$VENV/bin/python' -" <<'PYTHON'
import sys
import warnings

import matplotlib
matplotlib.use("Agg")
from matplotlib import font_manager
import matplotlib.pyplot as plt

families = {f.name for f in font_manager.fontManager.ttflist}
for needed in ("Noto Sans CJK SC", "Noto Serif CJK SC", "Noto Sans Mono CJK SC",
               "WenQuanYi Micro Hei", "Droid Sans Fallback"):
    if needed not in families:
        raise SystemExit(f"bio software: matplotlib does not see {needed!r} among its {len(families)} "
                         "families; the font is installed but unusable")
if matplotlib.rcParams["font.family"][0] != "DejaVu Sans":
    raise SystemExit("bio software: DejaVu Sans is no longer the first default family, so Latin output "
                     "would change; refusing to ship it")
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter("always")
    figure, axes = plt.subplots(figsize=(3.2, 2.2), dpi=90)
    axes.plot([1, 2, 3], [-1, 2, 3], marker="o", label="野生型")
    axes.set_title("基因表达量 ΔΔCt (n=3)")
    axes.set_xlabel("样本编号")
    axes.set_ylabel("相对表达量")
    axes.legend()
    figure.tight_layout()
    figure.savefig("/tmp/bio-software-cjk.png")
    missing = [str(w.message) for w in caught if "missing from font" in str(w.message)]
if missing:
    raise SystemExit(f"bio software: {len(missing)} glyph(s) still missing: {missing[0]}")
print("   ok   a chart with Chinese labels renders with no missing glyph")
PYTHON
  rm -f /tmp/bio-software-cjk.png
  # The check just wrote the font list cache. It is right today, and it is one more thing that could be
  # wrong tomorrow; a container rebuilds it once, measured at 0.82s for the first figure against
  # 0.54-0.65s after. The directory stays, so that the runtime user can write it without anything
  # having to create it first.
  rm -f /tmp/.matplotlib/fontlist-*.json
fi

# matplotlib's own style sheets are the other half of the font problem, and they undo the one above.
# Seven of the 31 it ships (classic and the six seaborn-v0_8 ones) set `font.family: sans-serif`,
# which replaces the four-family default written into matplotlibrc with the generic alias -- and the
# alias takes the FIRST EXISTING family of font.sans-serif and does no per-glyph fallback. So
# `plt.style.use("seaborn-v0_8-whitegrid")`, which is what a research figure is usually written with,
# puts every Chinese label back to a box. v2.4.3-bio6 shipped with that, as a stated limit.
#
# The edit appends the CJK families to font.family, after the alias and not inside it: the alias still
# resolves first, so the Latin font does not move, and the glyphs it cannot draw now have somewhere to
# go. Measured on bio6 before shipping this: an English chart is byte-identical under all seven
# (sha256 of the PNG), a Chinese one goes from 10-15 missing glyphs to none. Naming the families
# outright instead (`font.family: Arial, Liberation Sans, DejaVu Sans, Noto Sans CJK SC, ...`) renders
# the same but prints 219 lines of `findfont: Font family 'Arial' not found.` per figure, straight at
# the model; the alias form prints nothing.
#
# What this does NOT fix: code that sets `font.family` to one font that is not in the image, as in
# `plt.rcParams["font.family"] = "SimHei"`. There is no SimHei here and matplotlib falls back to
# DejaVu Sans with a `findfont` warning. The bioresearch agent is told to write a list instead.
if wants styles; then
  echo "== matplotlib's style sheets: the seven that pin the font family to the alias"
  "$VENV/bin/python" - <<'PYTHON'
import pathlib
import re

import matplotlib

CJK = "Noto Sans CJK SC, WenQuanYi Micro Hei, Droid Sans Fallback"
# Everything that lives in this file is exactly `font.family: sans-serif`, in two spellings: the
# seaborn ones have no padding, classic.mplstyle lines its colons up.
PATTERN = re.compile(r"(?m)^font\.family([ \t]*):([ \t]*)sans-serif[ \t]*$")
EXPECTED = {"classic.mplstyle", "seaborn-v0_8.mplstyle", "seaborn-v0_8-dark.mplstyle",
            "seaborn-v0_8-darkgrid.mplstyle", "seaborn-v0_8-ticks.mplstyle",
            "seaborn-v0_8-white.mplstyle", "seaborn-v0_8-whitegrid.mplstyle"}

stylelib = pathlib.Path(matplotlib.__file__).parent / "mpl-data" / "stylelib"
changed = set()
for path in sorted(stylelib.glob("*.mplstyle")):
    text = path.read_text(encoding="utf-8")
    new, count = PATTERN.subn(
        lambda m: f"font.family{m.group(1)}:{m.group(2)}sans-serif, {CJK}", text)
    if count == 0:
        continue
    if count != 1:
        raise SystemExit(f"bio software: {path} sets font.family {count} times; re-read this edit")
    path.write_text(new, encoding="utf-8")
    changed.add(path.name)
if not EXPECTED <= changed:
    raise SystemExit(f"bio software: these style sheets no longer pin font.family to the alias: "
                     f"{sorted(EXPECTED - changed)}; matplotlib changed them and this edit has to be "
                     "re-read")
print(f"   rewrote font.family in {len(changed)} style sheets: {' '.join(sorted(changed))}")
PYTHON

  echo "== checking a Chinese chart renders under every style the image ships"
  # As the runtime user, with the runtime's own MPLCONFIGDIR, over every style name the model can
  # pass to plt.style.use -- not just the seven -- plus the default.
  su -s /bin/sh opencode -c "MPLCONFIGDIR=/tmp/.matplotlib MPLBACKEND=Agg '$VENV/bin/python' -" <<'PYTHON'
import contextlib
import io
import warnings

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

bad = []
for style in ["default"] + plt.style.available:
    plt.style.use("default")
    if style != "default":
        plt.style.use(style)
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr), warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        figure, axes = plt.subplots(figsize=(3.2, 2.2), dpi=72)
        axes.plot([1, 2, 3], [-1.5, 2, 3], marker="o", label="野生型")
        axes.set_title("基因表达量 ΔΔCt (n=3)")
        axes.set_xlabel("样本编号")
        axes.legend()
        figure.savefig("/tmp/bio-software-style.png")
        plt.close(figure)
        missing = [str(w.message) for w in caught if "missing from font" in str(w.message)]
    noise = [line for line in stderr.getvalue().splitlines() if "findfont" in line]
    if missing or noise:
        bad.append(f"{style}: {len(missing)} missing glyph(s), {len(noise)} findfont line(s) "
                   f"({(missing or noise)[0][:60]})")
if bad:
    raise SystemExit("bio software: " + "; ".join(bad))
print(f"   ok   {len(plt.style.available) + 1} styles, Chinese labels, no missing glyph and no "
      "findfont warning in any of them")
PYTHON
  rm -f /tmp/bio-software-style.png
  # Same reason as the fonts part: the check above wrote the font list cache, and it is the container
  # that should build its own.
  rm -f /tmp/.matplotlib/fontlist-*.json
fi

# The byte-code caches are completed, not thrown away. /opt/innoscale is read-only for the runtime
# user, so a .pyc this build does not ship can never be written at run time, and every `import pandas`
# pays full byte-compilation again -- measured on the finished images, 1.05s became 1.75s for
# `import pandas, matplotlib.pyplot, Bio, numpy, scipy`. An earlier version of this script deleted
# every __pycache__ in the venv right here to shrink the layer, which saved ~10 MiB compressed and
# cost that 0.7s on every Python process for the life of the image: that is what v2.4.3-bio4 shipped
# with. pip byte-compiles what it installs, so in a from-scratch build this has little left to do; its
# job is an image whose caches are incomplete, where it restores the lot (measured in bio4: 9084 files,
# 154 MiB on disk, 55.5 MiB compressed). It is its own part so that all of that lands in one layer of
# its own instead of inside whichever part happens to run first.
if wants pycache; then
  echo "== byte-compiling what is missing from $VENV"
  before=$(find "$VENV" -name "*.pyc" | wc -l)
  # compileall exits non-zero if any file fails to compile. Measured on this venv it exits 0, but a
  # future package shipping a py2-only or deliberately broken module must not fail the build over a
  # cache, so the status is reported and not propagated.
  "$VENV/bin/python" -m compileall -q "$VENV/lib" && st=0 || st=$?
  after=$(find "$VENV" -name "*.pyc" | wc -l)
  bytes=$(find "$VENV" -name "*.pyc" -printf "%s\n" | awk "{s+=\$1} END{printf \"%.0f\", s/1048576}")
  echo "   compileall exit $st: $before -> $after .pyc, ${bytes} MiB on disk"
  # The point of the exercise, checked rather than assumed.
  [ "$after" -ge 700 ] || { echo "bio software: only $after byte-code caches in the venv; /opt/innoscale is read-only at run time so these can never be written -- refusing to ship it" >&2; exit 1; }
  "$VENV/bin/python" -c "import pandas, matplotlib.pyplot, Bio, numpy, scipy" \
    || { echo "bio software: the harness libraries no longer import after compiling" >&2; exit 1; }
  echo "   ok   the caches are in the image, and the harness libraries still import"
fi

# Everything this run installed is then asked to run, or the build fails. A tool that is installed but
# broken -- a missing shared library, say -- fails here rather than in front of the model.
if wants cli; then
  echo "== checking every tool runs"
  # Several of these (seqtk, bwa) only ever print their usage and exit non-zero, which still proves
  # they run, so the output decides and not the exit status. The command is run once and its output
  # captured: a pipeline would hand `pipefail` the tool's own non-zero status and fail the check.
  check() {
    local name="$1"; shift
    local out status
    set +e
    out="$("$@" 2>&1)"
    status=$?
    set -e
    if [ "$status" -eq 0 ]; then
      echo "   ok   $name"
      return 0
    fi
    if printf '%s' "$out" | head -12 | grep -qiE "usage|version|command|option|[0-9]+\.[0-9]+"; then
      echo "   ok   $name (prints its usage)"
      return 0
    fi
    echo "   FAIL $name: \`$*\` exited $status and said: $(printf '%s' "$out" | head -2 | tr '\n' ' ')" >&2
    return 1
  }
  check blastn        blastn -version
  check blastp        blastp -version
  check makeblastdb   makeblastdb -version
  check hmmsearch     hmmsearch -h
  check hmmbuild      hmmbuild -h
  check mafft         mafft --version
  check muscle        muscle -version
  check clustalo      clustalo --version
  check fasttree      fasttree -help
  check needle        needle -help
  check transeq       transeq -help
  check infoseq       infoseq -help
  check seqtk         seqtk
  check primer3_core  primer3_core --help
  check samtools      samtools --version
  check bcftools      bcftools --version
  check tabix         tabix --version
  check bedtools      bedtools --version
  check bwa           bwa
  check minimap2      minimap2 --version
  check fastp         fastp --version

  echo "== one real alignment"
  tmp="$(mktemp -d)"
  printf '>a\nMKWVTFISLLLLFSSAYSRGV\n' > "$tmp/q.faa"
  printf '>b\nMKWVTFISLLLLFSSAYSRGVFRR\n' > "$tmp/s.faa"
  makeblastdb -in "$tmp/s.faa" -dbtype prot -out "$tmp/db" >/dev/null
  blastp -query "$tmp/q.faa" -db "$tmp/db" -outfmt 6 | head -1
  rm -rf "$tmp"
fi

if wants py-clients; then
  echo "== checking the client libraries import"
  "$VENV/bin/python" -c "
import importlib, sys
missing = []
for module in ['mcp', 'mcp.client.streamable_http', 'mcp.client.sse', 'fastmcp', 'pptx']:
    try:
        importlib.import_module(module)
        print(f'   ok   {module}')
    except Exception as error:
        missing.append(f'{module}: {type(error).__name__}')
if missing:
    print('   FAIL ' + '; '.join(missing), file=sys.stderr)
    raise SystemExit(1)
"
fi

if wants py-chem; then
  echo "== checking rdkit imports and computes"
  "$VENV/bin/python" -c "
from rdkit import Chem
from rdkit.Chem import Descriptors
m = Chem.MolFromSmiles('CC(=O)Oc1ccccc1C(=O)O')
print(f'   ok   rdkit: aspirin MW {Descriptors.MolWt(m):.2f}, {m.GetNumAtoms()} heavy atoms')
"
fi

if wants py-cloning; then
  echo "== checking pydna package imports"
  "$VENV/bin/python" -c "
import pydna
from pydna.dseqrecord import Dseqrecord
print(f'   ok   pydna {getattr(pydna, \"__version__\", \"installed\")}')
"
fi

echo "== bio software ($PART) installed and verified"
