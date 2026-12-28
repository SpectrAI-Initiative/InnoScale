---
case_id: T03_lab_cloning_goldengate_file
official_key: labbench2/cloning/file/21e4def0-1c9f-4628-8724-81db65cdb7f8
arm: v65-oc
run: final-p2x
grade: PASS
n_requests: 40
elapsed_seconds: 1667.5s
---

## Design summary

**Destination (minicircle) backbone — `bsai-mcs-cloning-vector-for-golden-gate.gb`**
3,479 bp circular, Ampᴿ (Addgene entry 482516, "BsaI-MCS cloning vector for golden gate"; backbone pMC BESPX-MCS2, *Minicircle Cloning Vector*). It contains exactly **two BsaI sites**, in inverted orientation, flanking a 30‑bp stuffer in the MCS:

| element | 1‑based position | sequence |
|---|---|---|
| BsaI (bottom strand) | 2206–2211 | `GAGACC` |
| 30‑bp stuffer | 2201–2230 | `CAGTAGAGACCGAATTCATCGATGGTCTCT` |
| BsaI (top strand) | 2224–2229 | `GGTCTC` |

Plus-strand cuts are before nt 2201 and before nt 2231 (Biopython/`digest`: cut positions 2201, 2231 → fragments 30 + 3,449 bp). BsaI therefore excises the stuffer and leaves a 3,449‑bp linear backbone whose ends are the two **non-palindromic 4‑nt 5′ overhangs fixed by the vector**: `…CTCGAG‑3′` with a bottom-strand 5′‑`ACTG` (top-strand equivalent **5′‑CAGT**) and a top-strand **5′‑CCAA** followed by `GGATCC…`. The insert must therefore start **5′‑CAGT** and end with a bottom-strand **5′‑TTGG** (= reverse complement of CCAA). No other overhang pair is possible with this backbone.

**Insert — mCherry from `pcmv-ha-mcherry.gb`**
The mCherry CDS is nt **892–1602** (711 bp, `ATG G…TAA`, 236 aa `MVSKGEEDNMAI…RHSTGGMDELYK*`). It contains no BsaI (`GGTCTC`/`GAGACC`), BsmBI or SapI site, so it can be amplified directly with BsaI‑tailed primers (the HA tag lying upstream, nt 838–864, is deliberately excluded). The 745‑bp amplicon carries BsaI in the tails only; digestion trims clamp + site + spacer and exposes exactly the required overhangs.

**Primers (5′→3′)**

| primer | sequence (clamp – **GGTCTC** – spacer – overhang – gene) | len | 3′ core Tm |
|---|---|---|---|
| mCherry‑GG‑F | `ACGTCG` `GGTCTC` `A` **`CAGT`** `ATGGTGAGCAAGGGCGAGGAGG` | 39 nt | 66.6 °C (22 nt) |
| mCherry‑GG‑R | `ACGTCG` `GGTCTC` `A` **`TTGG`** `TTACTTGTACAGCTCGTCCATGCCG` | 42 nt | 65.0 °C (25 nt) |

Both bind uniquely (forward at nt 892 on the top strand, reverse at nt 1578 on the bottom strand), full-primer Tm ≈ 77–78 °C, heterodimer Tm 24 °C, no off-target seed matches. The 6‑nt 5′ clamp gives BsaI enough double-stranded substrate; the single spacer base is consumed with the site.

## Bench steps

1. **PCR** the 745‑bp mCherry cassette from `pcmv-ha-mcherry.gb` (Q5/Phusion, 25 cycles, 60 °C anneal, 30 s extension, 2 % DMSO optional). **DpnI‑digest** the product (template is dam‑methylated) and column/SPRI‑purify — this is essential because the template plasmid is Ampᴿ like the product.
2. **Prepare the backbone**: digest 1 µg `bsai-mcs-cloning-vector-for-golden-gate.gb` with BsaI‑HFv2 (37 °C, 1 h; 60 °C, 20 min), then **gel‑purify the 3,449‑bp band** (removes the 30‑bp stuffer, which has the same cohesive ends and could otherwise re‑close the backbone, and removes undigested vector).
3. **Golden Gate reaction (20 µL)**: ~75 ng (0.03 pmol) backbone + 3‑fold molar excess insert (~65 ng of the 745‑bp fragment) + 1 µL BsaI‑HFv2 (NEB R3733) or the NEB Golden Gate Assembly Mix (E1601) + 1 µL T4 DNA ligase (400 U) + 2 µL 10× T4 ligase buffer with 10 mM ATP. Cycle 30× (37 °C 1 min / 16 °C 1 min) or 37 °C 60 min, then **60 °C 5 min** (heat‑kill BsaI), 4 °C hold. BsaI leaves 5′ phosphates, so no PNK step is needed.
4. **Transform 2–5 µL into DH5α**, select on LB/Amp 100 µg/mL, 37 °C (also plate a vector‑only/no‑insert control and an undigested‑vector control).
5. **Screen**: colony PCR (M13/pUC Forward + the mCherry‑R core, or T7 + mCherry‑R), or XhoI + BamHI digest — both sites are unique in the product and release a **~725‑bp insert band** (the empty vector gives only ~45 bp at that MCS). Confirm both junctions by Sanger sequencing with M13/pUC Forward and M13 Reverse primers.

## Expected product (in silico verified)

**4,164 bp circular plasmid** = 3,449‑bp backbone + 4 bp (`CAGT`) + 711‑bp mCherry CDS, with the seams

* `…GGGTAATCTC**GAG**|**CAGT**|**ATG**GTGAGCAAGGGCGAGGAG…` (XhoI‑proximal junction)
* `…GGACGAGCTGTACAA**GTAA**|**CCAA**|**GG**ATCC TGCAGATCTG…` (BamHI‑proximal junction)

mCherry is placed in the **sense orientation** downstream of the vector T7 promoter with its own ATG and TAA stop (intact 236‑aa ORF), the whole backbone is otherwise unchanged, and **no BsaI site remains** (`clonesim` status **PASS**, junctions `CAGT`/`CCAA`, ORF audit mCherry 236 aa intact‑with‑stop, AmpR 286 aa intact, GC 49.78 %). The 4‑nt `CAGT`/`CCAA` scars are typical Golden Gate footprints (5′ UTR of the T7 transcript and a 3′ spacer before BamHI).

<protocol>
goldengate(
    pcr(pcmv-ha-mcherry.gb, "ACGTCGGGTCTCACAGTATGGTGAGCAAGGGCGAGGAGG", "ACGTCGGGTCTCATTGGTTACTTGTACAGCTCGTCCATGCCG"),
    bsai-mcs-cloning-vector-for-golden-gate.gb,
    enzymes="BsaI"
)
</protocol>
