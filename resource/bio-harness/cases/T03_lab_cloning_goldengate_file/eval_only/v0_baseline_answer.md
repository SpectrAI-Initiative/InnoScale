---
case_id: T03_lab_cloning_goldengate_file
official_key: labbench2/cloning/file/21e4def0-1c9f-4628-8724-81db65cdb7f8
arm: v0-baseline-oc
run: final-p2f
grade: FAIL
n_requests: 57
elapsed_seconds: 1526.1s
---

## Design summary

**Destination vector — `bsai-mcs-cloning-vector-for-golden-gate.gb` (3,479 bp)**

The vector contains two outward-facing BsaI sites in its MCS:

- `GAGACC` at 2206–2211 (reverse orientation)
- `GGTCTC` at 2224–2229 (forward orientation)

BsaI digestion removes a 30-bp dropout:

`CAGTAGAGACCGAATTCATCGATGGTCTC`

and leaves a **3,449-bp backbone** with 4-nt overhangs:

- left/5′ overhang: **CAGT**
- right/3′ overhang: **CCAA** (top strand)

The insert must therefore begin with **CAGT** and end with a bottom-strand **TTGG** overhang (reverse complement of CCAA). The final junction sequence is:

`vector—CAGT—mCherry(TAA)—CCAA—vector`

**Insert — mCherry from `pcmv-ha-mcherry.gb`**

Use the annotated **711-bp mCherry CDS** (positions 892–1602), not the upstream HA tag or the vector backbone. The mCherry CDS contains **no internal BsaI sites**, so it is compatible with BsaI Golden Gate.

**Primers (5′→3′)**

| Primer | Sequence | Purpose |
|---|---|---|
| mCherry-CAGT-F | `ATCGGTCTCTCAGTATGGTGAGCAAGGGCGAGGAGG` | Adds BsaI site, CAGT overhang, and mCherry start |
| mCherry-TTGG-R | `GATGGTCTCTTTGGTTACTTGTACAGCTCGTCCATGCC` | Adds BsaI site, TTGG overhang (rc of CCAA), and mCherry end including stop codon |

The PCR product is 725 bp; BsaI digestion releases a **715-bp insert** consisting of `CAGT` + the 711-bp mCherry CDS. The final plasmid is **4,164 bp**, with the mCherry ORF intact and no residual BsaI sites.

## Recommended steps

1. **PCR-amplify mCherry** from `pcmv-ha-mcherry.gb` with the two primers above; purify the ~725-bp product.
2. **Digest the vector and insert with BsaI-HFv2**; gel-purify the 3,449-bp vector backbone and the 715-bp insert. Removing the 30-bp dropout prevents it from re-ligating into the vector.
3. **Golden Gate reaction** (10 µL):
   - 1 µL T4 DNA ligase buffer
   - 25–50 ng mCherry insert
   - 100 ng BsaI-MCS vector
   - 0.5 µL BsaI-HFv2
   - 0.5 µL T4 DNA ligase
   - water to 10 µL
   - Cycle: 6× (37 °C 20 min, 16 °C 15 min), then 37 °C 30 min, 80 °C 15 min.
4. **Transform into DH5α** and select with **ampicillin 100 µg/mL** (the vector is AmpR). Screen colonies by PCR across the insert junctions and verify the 4,164-bp plasmid by restriction digest and Sanger/whole-plasmid sequencing.
5. **Produce minicircle DNA**: transform the sequence-verified plasmid into the minicircle producer strain *E. coli* ZYCY10P3S2T (SBI MN900A-1), induce phiC31/I-SceI with arabinose according to the manufacturer’s protocol, and purify the minicircle DNA. Verify removal of the bacterial backbone by agarose gel.

## Final protocol expression

<protocol>
goldengate(
    bsai-mcs-cloning-vector-for-golden-gate.gb,
    pcr(
        pcmv-ha-mcherry.gb,
        "ATCGGTCTCTCAGTATGGTGAGCAAGGGCGAGGAGG",
        "GATGGTCTCTTTGGTTACTTGTACAGCTCGTCCATGCC"
    ),
    enzymes="BsaI"
)
</protocol>
