#!/bin/sh
# Every bio command-line tool the image carries, given a real input and checked on its real output --
# not `--version`. test/software.sh proves the tools are installed and on PATH; this proves they work.
#
# Run inside the image, as the runtime user:
#   docker run --rm --user 1000:1000 -v "$PWD/test":/t:ro --entrypoint /bin/sh <image> /t/tools.sh
#
# EMBOSS gets the most attention here: bio-software.sh deletes 454 MB of its taxonomy, OBO and index
# data to keep the layer small, so these checks are what prove the scoring matrices and codon tables
# it actually needs are still there.
# An image built with WITH_BIO_SOFTWARE=0 (v2.4.3-bio3 is one) legitimately has none of this. Say so
# and pass, rather than reporting 26 failures for a choice the build made on purpose.
if ! command -v blastp >/dev/null 2>&1; then
  echo "  skipped: this image was built without the bio software (no blastp on PATH)"
  exit 0
fi

cd "$(mktemp -d)" || exit 1
pass=0; fail=0
ok()   { pass=$((pass+1)); echo "  ok   $1"; }
bad()  { fail=$((fail+1)); echo "  FAIL $1: $2"; }
try()  { name="$1"; shift; out=$("$@" 2>&1); st=$?; }

cat > a.fa <<'F'
>s1
MKVLATTLLASLLLSAAHAQTPVFEKCELARTLKRLGLDGYKGVSLANWVCLAKWESGYNTEATNYNPGDQSTDYGIFQINSRYWCDDGKTSGAVNACHISC
>s2
MKALIVLGLVLLSVTVQGKVFERCELARTLKRLGMDGYRGISLANWMCLAKWESGYNTRATNYNAGDRSTDYGIFQINSRYWCNDGKTPGAVNACHLSC
F
cat > n.fa <<'F'
>n1
ATGAAAGTTCTAGCTACCACCCTACTGGCTTCTCTGCTGCTGTCTGCTGCTCATGCTCAAACTCCAGTTTTCGAAAAATGTGAACTGGCTCGTACTCTGAAACGTCTGGGTCTGGACGGTTACAAAGGT
>n2
ATGAAAGCTCTAATCGTTCTGGGTCTGGTTCTGCTGTCTGTTACTGTTCAAGGTAAAGTTTTCGAACGTTGTGAACTGGCTCGTACTCTGAAACGTCTGGGTATGGACGGTTACCGTGGT
F

# --- alignment / search ---
makeblastdb -in a.fa -dbtype prot -out db >/dev/null 2>&1 && [ -f db.phr ] && ok "makeblastdb built a protein db" || bad makeblastdb "no db"
n=$(blastp -query a.fa -db db -outfmt 6 2>/dev/null | wc -l); [ "$n" -ge 2 ] && ok "blastp: $n hsps" || bad blastp "only $n rows"
makeblastdb -in n.fa -dbtype nucl -out ndb >/dev/null 2>&1
n=$(blastn -query n.fa -db ndb -outfmt 6 2>/dev/null | wc -l); [ "$n" -ge 2 ] && ok "blastn: $n hsps" || bad blastn "only $n rows"
n=$(tblastn -query a.fa -db ndb -outfmt 6 2>/dev/null | wc -l); [ "$n" -ge 1 ] && ok "tblastn: $n hsps" || bad tblastn "only $n rows"
mafft --quiet a.fa > aln.fa 2>/dev/null && [ -s aln.fa ] && ok "mafft aligned 2 seqs" || bad mafft "empty"
muscle -align a.fa -output m.afa >/dev/null 2>&1 && [ -s m.afa ] && ok "muscle aligned" || bad muscle "empty"
clustalo -i a.fa -o c.afa --force >/dev/null 2>&1 && [ -s c.afa ] && ok "clustalo aligned" || bad clustalo "empty"
hmmbuild -o /dev/null h.hmm aln.fa >/dev/null 2>&1 && [ -s h.hmm ] && ok "hmmbuild built a profile" || bad hmmbuild "no hmm"
hmmsearch --noali h.hmm a.fa 2>/dev/null | grep -q "s1" && ok "hmmsearch found s1" || bad hmmsearch "no hit"
# FastTree needs at least three DISTINCT sequences: duplicating a two-sequence alignment gives it two
# names it has already seen and it returns nothing. /usr/bin/FastTree and fasttreeMP are the same tool.
cat > t4.afa <<'F'
>a
MKVLATTLLASLLLSAAHAQTPVFEKCELARTLKRLGLDGYKG
>b
MKALIVLGLVLLSVTVQGKVFERCELARTLKRLGMDGYRGISL
>c
MKVLATTLLASLLLSAAHAQTPVFEKCELARTLKRLGLDGFKG
>d
MKALIVLGLVLLSVTVQGKVFERCELARTLKRLGMDGWRGISL
F
fasttree -nopr -quiet t4.afa 2>/dev/null | grep -q "a:" && ok "fasttree built a tree from 4 sequences" || bad fasttree "no tree"

# --- EMBOSS, the one whose data directory I trimmed ---
transeq -sequence n.fa -outseq p.fa -auto 2>/dev/null && grep -q "MKVLATT" p.fa && ok "EMBOSS transeq used its codon table" || bad transeq "bad translation"
needle -asequence a.fa:s1 -bsequence a.fa:s2 -gapopen 10 -gapextend 0.5 -outfile nw.txt -auto 2>/dev/null \
  && grep -qi "identity" nw.txt && ok "EMBOSS needle read EBLOSUM62 (scoring matrix still present)" || bad needle "$(tail -2 nw.txt 2>/dev/null)"
water -asequence a.fa:s1 -bsequence a.fa:s2 -gapopen 10 -gapextend 0.5 -outfile sw.txt -auto 2>/dev/null \
  && grep -qi "identity" sw.txt && ok "EMBOSS water aligned locally" || bad water "no result"
pepstats -sequence a.fa:s1 -outfile ps.txt -auto 2>/dev/null && grep -qi "Molecular weight" ps.txt \
  && ok "EMBOSS pepstats read Eamino.dat" || bad pepstats "no weight"
revseq -sequence n.fa:n1 -outseq r.fa -auto 2>/dev/null && [ -s r.fa ] && ok "EMBOSS revseq" || bad revseq "empty"
cusp -sequence n.fa -outfile cu.txt -auto 2>/dev/null && [ -s cu.txt ] && ok "EMBOSS cusp codon usage" || bad cusp "empty"
# primersearch wants a real primer file (name, forward, reverse, tab separated); /dev/null is rejected.
printf 'pair1\tATGAAAGTTCTAGCTACC\tACCCGTTTCAGAGTACGA\n' > primers.txt
primersearch -seqall n.fa -infile primers.txt -mismatchpercent 10 -outfile pr.txt -auto 2>/dev/null \
  && grep -q "pair1" pr.txt && ok "EMBOSS primersearch read the primer pair" || bad primersearch "no report"

# --- reads / variants ---
seqtk seq -r n.fa > rc.fa 2>/dev/null && [ -s rc.fa ] && ok "seqtk revcomp" || bad seqtk "empty"
printf '@r1\nATGAAAGTTCTAGCTACCACCCTACTGGCTTCTCTG\n+\nIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII\n' > r.fq
fastp -i r.fq -o out.fq --json /dev/null --html /dev/null >/dev/null 2>&1 && [ -s out.fq ] && ok "fastp filtered a read" || bad fastp "empty"
bwa index n.fa >/dev/null 2>&1 && bwa mem n.fa r.fq 2>/dev/null | grep -q "^r1" && ok "bwa mem mapped the read" || bad bwa "no alignment"
minimap2 -a n.fa r.fq 2>/dev/null | grep -q "^r1" && ok "minimap2 mapped the read" || bad minimap2 "no alignment"
bwa mem n.fa r.fq 2>/dev/null > s.sam
samtools view -b s.sam > s.bam 2>/dev/null && samtools sort -o ss.bam s.bam >/dev/null 2>&1 \
  && samtools index ss.bam >/dev/null 2>&1 && ok "samtools view/sort/index" || bad samtools "pipeline broke"
samtools faidx n.fa >/dev/null 2>&1 && bcftools mpileup -f n.fa ss.bam 2>/dev/null | grep -q "^#" \
  && ok "bcftools mpileup read the bam" || bad bcftools "no vcf"
printf 'n1\t0\t10\tA\nn1\t5\t20\tB\n' > b.bed
bedtools merge -i b.bed 2>/dev/null | grep -q "n1" && ok "bedtools merge" || bad bedtools "no output"
printf '##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\nn1\t5\t.\tA\tT\t.\t.\t.\n' > v.vcf
bgzip -c v.vcf > v.vcf.gz 2>/dev/null && tabix -p vcf v.vcf.gz >/dev/null 2>&1 && ok "bgzip + tabix indexed a vcf" || bad tabix "no index"
# --- primer3 ---
printf 'SEQUENCE_ID=t\nSEQUENCE_TEMPLATE=%s\nPRIMER_TASK=generic\nPRIMER_PICK_LEFT_PRIMER=1\nPRIMER_PICK_RIGHT_PRIMER=1\nPRIMER_OPT_SIZE=20\nPRIMER_PRODUCT_SIZE_RANGE=60-120\n=\n' \
  "$(grep -v '>' n.fa | tr -d '\n')" > p3.txt
primer3_core p3.txt 2>/dev/null | grep -q "PRIMER_LEFT_0_SEQUENCE" && ok "primer3_core picked a primer pair" || bad primer3_core "no pair"
python -c "
import primer3
r=primer3.bindings.design_primers({'SEQUENCE_ID':'t','SEQUENCE_TEMPLATE':'$(grep -v '>' n.fa | tr -d '\n')'},{'PRIMER_PRODUCT_SIZE_RANGE':[[60,120]]})
assert r['PRIMER_LEFT_0_SEQUENCE']
print('  ok   primer3-py designed', r['PRIMER_LEFT_NUM_RETURNED'], 'left primers')" 2>/dev/null || bad primer3-py "design_primers failed"
echo
echo "pass=$pass fail=$fail"
[ "$fail" -eq 0 ]
