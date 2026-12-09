## The change: fix the Zombie NIR heat-kill in Step 21a.i (protocol.pdf) — 5 °C → 95 °C for 2 min

Step 21a.i reads "Heat-kill the cells … by placing the tube in a **5 °C** water bath for 2 min." That is a cold bath — it does not kill anything (the published protocol uses **95 °C for 2 min**; 56 °C for 30 min also works). Change this one step so the "~50 % live" Zombie NIR control really contains dead cells, and confirm ~50 % viability before transferring the 25 µL to the Zombie NIR single-stain well.

## Why this explains both of your problems

- **Positive signal in almost every sample:** the heat-killed well is your *only* dead-cell reference for the amine-reactive viability dye. At 5 °C the cells stay ~90–100 % viable, so this "positive" control is essentially all negative. The ID7000 software then has no true Zombie NIR⁺ population to gate (Step 29i asks for the top 1/3 of the positive population), so it builds the spectral reference from autofluorescence/noise. Because Zombie NIR (~780 nm emission) is unmixed in the same far-red detectors as APC, APC-Fire750, Spark NIR 685 and the PE-Fire dyes, that wrong reference leaks into all samples — exactly the "unstained cells should not appear positive for any marker … may be due to unmixing issues" failure the protocol itself warns about (Step 31g, Figure 6).
- **Clumping despite mixing:** with the viability control invalid, the live/dead gate is never properly set, so dead/dying thawed PBMCs are never excluded. Those cells bind antibody non-specifically (adding to the pan-positivity) and release DNA/nuclear material that glues cells into aggregates, which is then locked in by the 1 % PFA fixation — clumps that pipetting cannot break up.

With a true 95 °C/2 min kill (~50 % Zombie NIR⁺), the dye gets a valid positive spectrum (correct unmixing, background returns to the origin) and a validated dead-cell gate lets those cells and their DNA-driven aggregates be excluded.
