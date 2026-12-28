#!/usr/bin/env bash
# The bio software the image carries, checked in the image as it will be served -- not at build time.
#
# bio-software.sh verifies everything while the image is being built; this verifies the same list in
# the finished image, because a layer can be built and then shadowed, and a Python package can be
# installed into the wrong interpreter. It also checks the thing the build cannot: that the runtime
# user (uid 1000, which is who the agent's `shell` runs as) can run all of it.
#
#   bash test/software.sh [image]
set -uo pipefail
image="${1:-innoscale-opencode-runtime:v2.4.3-bio10}"
docker="${DOCKER:-sudo -n docker}"

# Run as uid 1000 with the image's own PATH, which is how the agent's shell sees the world.
run() { $docker run --rm -u 1000:1000 --entrypoint bash "$image" -lc "$1" 2>&1; }

failed=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; failed=$((failed + 1)); }

# An image built with WITH_BIO_SOFTWARE=0 -- v2.4.3-bio3 is one, and it is a deliberate build, not a
# broken one -- has none of this. Say so and pass, instead of reporting every check as a failure.
if [ -z "$(run 'command -v blastp')" ]; then
  echo "skipped: this image was built without the bio software (no blastp on PATH)"
  exit 0
fi

echo "== the command-line tools, as uid 1000"
out="$(run '
for t in blastn blastp blastx makeblastdb blastdbcmd hmmsearch hmmbuild hmmscan jackhmmer \
         mafft muscle clustalo fasttree needle water transeq revseq infoseq seqret seqtk \
         primer3_core samtools bcftools tabix bgzip bedtools bwa minimap2 fastp; do
  if command -v "$t" >/dev/null 2>&1; then echo "HAVE $t"; else echo "MISS $t"; fi
done')"
echo "$out" | grep "^MISS" | sed 's/^MISS /   missing: /'
have="$(echo "$out" | grep -c "^HAVE")"
miss="$(echo "$out" | grep -c "^MISS")"
if [ "$miss" -eq 0 ]; then ok "$have command-line tools are on the runtime user's PATH"; else bad "$miss of $((have + miss)) tools are missing"; fi

echo "== the Python packages, in the interpreter the agent gets"
out="$(run 'python -c "
import importlib, sys
print(sys.executable)
for m in [\"Bio\", \"primer3\", \"numpy\", \"scipy\", \"pandas\", \"requests\", \"matplotlib.colors\",
          \"fitz\", \"PIL\", \"openpyxl\", \"docx\", \"bs4\", \"lxml\",
          \"mcp\", \"mcp.client.streamable_http\", \"fastmcp\", \"pptx\", \"rdkit.Chem\", \"pydna\"]:
    try:
        importlib.import_module(m); print(\"HAVE\", m)
    except Exception as e:
        print(\"MISS\", m, type(e).__name__)
"')"
echo "$out" | grep -E "^MISS" | sed 's/^MISS /   missing: /'
# pymupdf writes a FutureWarning to stderr on import, so pick the interpreter line by its shape.
interp="$(echo "$out" | grep -oE "^/[^ ]*/bin/python[0-9.]*$" | head -1)"
if [ "$interp" = "/opt/innoscale/bio-python/venv/bin/python" ]; then ok "python is the harness venv ($interp)"; else bad "python is $interp, not the harness venv"; fi
if ! echo "$out" | grep -q "^MISS"; then ok "$(echo "$out" | grep -c '^HAVE') Python packages import"; else bad "a Python package is missing"; fi

echo "== one real computation each"
out="$(run '
cd "$(mktemp -d)"
printf ">a\nMKWVTFISLLLLFSSAYSRGV\n" > q.faa
printf ">b\nMKWVTFISLLLLFSSAYSRGVFRR\n" > s.faa
makeblastdb -in s.faa -dbtype prot -out db >/dev/null 2>&1 && blastp -query q.faa -db db -outfmt 6 | head -1
printf ">x\nATGGCCATTGTAATGGGCCGC\n" > n.fa
transeq -sequence n.fa -outseq p.fa >/dev/null 2>&1 && head -2 p.fa | tail -1
seqtk comp n.fa | head -1
python -c "
from rdkit import Chem
from rdkit.Chem import Descriptors
m = Chem.MolFromSmiles(\"CC(=O)Oc1ccccc1C(=O)O\")
print(f\"rdkit {Descriptors.MolWt(m):.2f}\")
import pydna
from pydna.dseqrecord import Dseqrecord
print(f\"pydna {getattr(pydna, '__version__', 'ok')}\")
"')"
echo "$out" | sed 's/^/   /'
echo "$out" | grep -q "^a[[:space:]]*b" && ok "blastp aligned the pair" || bad "blastp produced no hit"
echo "$out" | grep -qi "MAIVMGR" && ok "transeq translated the sequence" || bad "transeq did not translate"
echo "$out" | grep -q "rdkit 180.16" && ok "rdkit computed aspirin's weight" || bad "rdkit did not compute"
echo "$out" | grep -q "^pydna " && ok "pydna imported cleanly" || bad "pydna failed to import"

echo
if [ "$failed" -eq 0 ]; then echo "the bio software is there and runs"; else echo "$failed check(s) failed"; fi
exit "$failed"
