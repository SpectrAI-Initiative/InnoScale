---
case_id: T04_lab_protocolqa2_pdf_file
official_key: labbench2/protocolqa2/file/dd9452aa-00a4-4ba0-af07-20521a40c087
arm: v65-oc
run: final-p2x
grade: PASS
n_requests: 25
elapsed_seconds: 364.6s
---

**What happened to the B cells — they were centrifuged at 50 × g, so they never formed a pellet and were then thrown away with the supernatant (step 7b → 7c).**

**The one change:** In step 7b ("Memory B cells plating [Day 6]"), spin the collected stimulated cells at **500 × g for 5 min at 18–22 °C**, not 50 × g.

**Why this explains zero spots**
- 50 × g for 5 min is ~10-fold below the force needed to sediment human lymphocytes/PBMC (the protocol itself uses 500 × g in steps 4 and 6a, and the published version of this protocol, PMC9910018, states 500 × g at this exact step — the supplied PDF's "50 × g" is the only altered value in the file).
- At 50 × g most of the day-6 cells stay dispersed in the ~1 mL culture medium, so step 7c ("discard supernatant") aspirates the cells themselves; only a trace, non-compact pellet remains. The subsequent resuspension (step 8) therefore contains far fewer than the 5.5 × 10⁵ cells required, and the "RBD" wells (1 × 10⁵ and 4 × 10⁵ cells) and "Total IgG" wells (0.15 × 10⁴ and 0.3 × 10⁴ cells) receive essentially no antibody-secreting cells.
- No IgG-secreting cell on the anti-IgG-coated membrane = no captured antibody = no spots, in **both** Total IgG and RBD wells — the pattern of Troubleshooting Problem 5, Context 1 ("insufficient number of cells plated… data are not useable"). The blank Total IgG wells are the diagnostic point: they rule out "no RBD-specific response" and localise the failure to the cells themselves, upstream of plating/detection.
- Corroborating checkpoint you would also have seen: the step 7d methylene-blue count should have come out far below the 5.5 × 10⁵ cells needed (<5 × 10⁴), and the discarded supernatant would have been turbid/cell-rich rather than clear.

Correcting 7b to 500 × g keeps the differentiated, antibody-secreting memory B cells in a compact pellet that survives supernatant removal, restoring both the Total IgG positive-control spots and the RBD-specific spots.
