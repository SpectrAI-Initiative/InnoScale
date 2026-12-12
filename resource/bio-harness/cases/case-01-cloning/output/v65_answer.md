## Design summary

**Backbone** — pLVX‑EGFP‑IRES‑puro (8,911 bp, circular). The EGFP ORF is at **2,869–3,588 bp** (`ATG…TAA`, 720 bp); I delete exactly this ORF and keep the upstream Kozak‑like `CCCTTCACC` (ends at 2,868) and the downstream `AAGGGTGGGCG…` / attB2 / IRES / PuroR / WPRE / LTRs.

**Insert** — record 1 of the supplied Ensembl FASTA, `ENST00000612748.1` (PEG10‑205), **2,585 nt** = 217‑nt 5′UTR + 2,352‑nt CDS (783 aa + stop) + 16‑nt 3′UTR. It is extracted to a single‑record file (`PEG10-205_cDNA.fa`) because the protocol parser requires single‑sequence inputs.

**Mutation** — "C295A" is applied at the **transcript level**: nt **295 C→A** of ENST00000612748.1 (this is CDS nt 78, third base of codon 26; `CAC→CAA`, p.H26Q). It is introduced redundantly into both internal insert PCR primers, then fixed in the 35‑bp overlap between the two insert pieces.

## Primers (5′→3′)

| Primer | nt | Sequence | Role |
|---|---|---|---|
| BB‑F | 65 | `ATCTTACAGTACCCTGTAAATACCTGTCATGTCCTAAGGGTGGGCGCGCCGACCCAGCTTTCTTG` | 35‑nt PEG10 3′‑end homology + backbone 3589–3618 |
| BB‑R | 65 | `CTTCGACACACACCAACCGAAGTTGAAGCGCGTGTGGTGAAGGGGGCGGCCGCGGAGCCTGCTTT` | RC of PEG10 5′‑end (35 nt) + RC backbone 2839–2868 |
| INS‑A‑F | 30 | `ACACGCGCTTCAACTTCGGTTGGTGTGTGT` | PEG10 nt 1–30 |
| INS‑A‑R | 50 | `CCTCCCAGCTGTAGCTTCACTTCTTTGGGGATGGAGGCCTGGATCCTGGC` | RC PEG10 270–319; carries A at 295 |
| INS‑B‑F | 56 | `TCCATCCCCAAAGAAGTGAAGCTACAGCTGGGAGGTCTCCTCCCACCCCAACCGTC` | PEG10 285–340; carries A at 295 |
| INS‑B‑R | 30 | `AGGACATGACAGGTATTTACAGGGTACTGT` | RC PEG10 2556–2585 |

## PCR products and Gibson assembly

- **Backbone**: 8,191‑bp core (vector minus the 720‑bp EGFP ORF, spanning the origin) + 70 bp of tails = **8,261 bp**.
- **Insert A**: PEG10 nt **1–319** (**319 bp**).
- **Insert B**: PEG10 nt **285–2585** (**2,301 bp**).
- **Gibson overlaps**: 35 bp at transcript nt 1–35, 35 bp at nt 285–319 (contains A295), and 35 bp at nt 2551–2585.
- **Product**: 8,191 + 2,585 = **10,776 bp** circular pLVX‑PEG10(C295A)‑IRES‑puro.

Wet‑lab: Q5/Phusion PCR (backbone ~8.2 kb, 5 min extension; insert A/B 30 s), DpnI‑treat, gel‑purify the three fragments, Gibson/HiFi assembly (50 °C, 60 min), transform NEB‑Stable/Stbl3, select with ampicillin, and verify both junctions plus the 295 region by Sanger sequencing (e.g., CMV‑F and IRES‑F/IRES‑reverse).

## In‑silico verification

`clonesim` reports **ok, 0 errors, 0 warnings**; the assembled 10,776‑bp circle is exactly `backbone[1..2868] + mutant transcript + backbone[3589..8911]`, contains the 2,585‑nt transcript once in the correct orientation, has no EGFP, keeps IRES/PuroR/AmpR/WPRE/LTRs intact, and translates the PEG10 ORF as 783 aa + stop with codon 26 = `CAA`.

<protocol>
gibson(
  pcr(plvx-egfp-ires-puro.gb, "ATCTTACAGTACCCTGTAAATACCTGTCATGTCCTAAGGGTGGGCGCGCCGACCCAGCTTTCTTG", "CTTCGACACACACCAACCGAAGTTGAAGCGCGTGTGGTGAAGGGGGCGGCCGCGGAGCCTGCTTT"),
  pcr(PEG10-205_cDNA.fa, "ACACGCGCTTCAACTTCGGTTGGTGTGTGT", "CCTCCCAGCTGTAGCTTCACTTCTTTGGGGATGGAGGCCTGGATCCTGGC"),
  pcr(PEG10-205_cDNA.fa, "TCCATCCCCAAAGAAGTGAAGCTACAGCTGGGAGGTCTCCTCCCACCCCAACCGTC", "AGGACATGACAGGTATTTACAGGGTACTGT")
)
</protocol>
