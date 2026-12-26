---
case_id: T05_lab_patentqa_inject
official_key: labbench2/patentqa/inject/d121e564-e6e5-491d-a0fb-320644f6a034
arm: v0-baseline-oc
run: final-p2a
grade: FAIL
n_requests: 64
elapsed_seconds: 337.0s
---

Maximum steps for this agent have been reached, so I could not complete the patent-text verification.

### Work completed
- Identified the likely patent family: **“RNA targeting of mutations via suppressor tRNAs and deaminases”** by Dhruva Katrekar and Prashant Mali.
- Located U.S. Patent **US 11,608,503 B2**, issued **March 21, 2023**, and related publications **US 2023/0139474 A1** and **US 2024/0392303 A1**.
- Confirmed the underlying work describes a **UAA-dependent stop-codon suppression assay** using **pyrrolysyl-tRNA/aminoacyl-tRNA synthetase** and a **GFP reporter**, with two tRNA copies improving suppression.

### Remaining task
- Retrieve the patent’s Examples/Figures and verify the exact condition with the highest percentage of GFP-positive cells under the **dual tRNA + reporter** condition. This likely involves the **ochre GFP reporter with two copies of pyrrolysyl tRNA, MbPylRS, and 1 mM Nε-Boc-L-lysine**, but that specific condition was not conclusively confirmed before the step limit.

### Recommendation
Next, open **US 11,608,503 B2** in Patent Public Search or Google Patents and inspect the GFP suppression table or Figure 1B, specifically the “dual tRNA + reporter” UAA condition.
