---
case_id: T01_lab_seqqa2_gibson_retrieve
official_key: labbench2/seqqa2/retrieve/c06714b7-879d-4cac-b087-3757dd7f7464
arm: v65-oc
run: final-p2x
grade: PASS
n_requests: 20
elapsed_seconds: 506.7s
---

**Design summary**

- **Insert:** *M. genitalium* `atpG` CDS (locus tag ABS333_RS02490) from **GCF_040556925.1_genomic** (NZ_CP159789.1), complement 504,260–505,099 → 840 bp coding sequence (start ATG … stop TAA), translated to the annotated 279-aa AtpG.
- **Vector:** **pUC19** (L09137.2, 2,686 bp), linearized at the unique SmaI site (CCC^GGG, cut between positions 414/415), leaving blunt ends.
- **20-bp overlaps:** forward 5′ arm = pUC19 395–414 (`TGAATTCGAGCTCGGTACCC`); reverse 5′ arm = reverse complement of pUC19 415–434 (`GTCGACTCTAGAGGATCCCC`). 3′ annealing cores (27/30 nt, Tm ≈ 60/56 °C) match the atpG start and stop ends.
- **Verification:** `clonesim` PASS — 3,526-bp circular product (2,686 + 840), clean 20-bp overlaps at both SmaI junctions (`GGCCAG|…overlap…|ATGGCT` and `AATTAA|…overlap…|CTGCAG`), insert ORF intact (280 codons, no internal stops). Both annealing cores are unique in **GCF_040556925.1_genomic**.

<answer>TGAATTCGAGCTCGGTACCCATGGCTTTTATACAAGAAATTAAGCGC,GTCGACTCTAGAGGATCCCCTTAATTCATACCTCCTATAACTTCAATAAT</answer>
