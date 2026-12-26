---
case_id: T10_see_structbio_blot_multi
official_key: see/3952e917-3b54-4877-b239-d4baf37a9b70
arm: v65-oc
run: final-p2x
grade: PASS
n_requests: 20
elapsed_seconds: 641.9s
---

The blind verifier independently reached the same per-option verdicts (A false, B false, C false, D true). Self-check: selection criterion = "select FALSE/incorrect statements" → verdicts marking false = A, B, C → final letters = A, B, C (identical, no option dropped or added).

{
  "analysis": "Source: Fig. 2 and Results of PMC13153358 (Nat Commun 2026, GluA1/A2 AMPA receptor; DOI 10.1038/s41467-026-71063-1). Three side-view states: Closed = ZK-bound (panels a/d), Open = Glu + PAM (R,R)-2b (panels b/e), Desensitized = Quis-bound (panels c/f). The selection instruction asks for the FALSE/incorrect statements, so the answer is the set of options judged false.\n\nA (FALSE): The open state is the one with pronounced gating-hinge distortion: 'the M3 helix in GluA1 unwinds by one helical turn, while the M3 helix in GluA2 kinks at the gating hinge A618' (green 'Gating hinge' arrows appear only in the open panel e). In the desensitized state 'the M3 helix is one helical turn longer in GluA1 ... and displays a non-kinked configuration at the gating hinge A618' (Fig. 6c). Thus helical distortion is greater in the OPEN state; the statement inverts the comparison. (Only the 'conformational tightening/constriction' half is true, so the conjunction fails.)\n\nB (FALSE): Green ZK (ZK200775) binds 'in the cleft between the D1 and D2 lobes' of each LBD clamshell — an intra-subunit ligand-binding cleft (outer edges of panel d) — not the inter-subunit dimerization (D1-D1) interface. That dimer interface is where the PAM (R,R)-2b (dark blue) binds (open state). ZK closes the pore allosterically by keeping the clamshell open, not by occupying a dimer interface.\n\nC (FALSE): The dark-blue molecule is the PAM (R,R)-2b, which binds 'at the LBD dimer interface' (inter-subunit D1-D1 contact), NOT in the deep D1-D2 cleft. The deep D1-D2 cleft is where the agonist Glu (red; also ZK/Quis) binds. Moreover gating is driven by agonist-induced clamshell closure and D2-lobe separation relayed through the M3-S2 linkers, not by a 'physical displacement pull' from (R,R)-2b. Wrong molecule/site and wrong causal mechanism.\n\nD (TRUE): In the activated (open) complex, 'one molecule of Glu bound between the D1 and D2 lobes of each individual LBD clamshell, and one molecule of (R,R)-2b bound at the LBD dimer interface.' So the activated complex wraps the agonist inside the inner LBD cleft AND carries a modulatory molecule ((R,R)-2b, dark blue) on the dimer's peripheral contact surface — exactly as shown (red Glu in the cleft, dark-blue 2b at the protomer-protomer interface).\n\nMechanical letter set: criterion = select false statements; verdicts A=false, B=false, C=false, D=true -> final = A, B, C. A blind verifier independently returned the same ledger (FALSE options = A, B, C).",
  "answer": "A, B, C"
}
