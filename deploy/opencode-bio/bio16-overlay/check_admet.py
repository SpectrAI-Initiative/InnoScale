"""Build-time check of the ADMET-AI install: the models load and predict a known molecule."""

import csv
import math
from importlib.metadata import version

import admet_ai
from admet_ai import ADMETModel

SMILES = "O=C(Nc1cccc2c1CCCC2)N1CCc2c([nH]c3ccccc23)C1c1cccc(F)c1F"
# RDKit's QED.qed gives 0.3544 for this molecule; ADMET-AI computes the same property.
EXPECTED_QED = 0.3544
ADMET_CSV = admet_ai.__file__.replace("__init__.py", "resources/data/admet.csv")

model = ADMETModel()
preds = model.predict(smiles=SMILES)
print(f"admet_ai {version('admet_ai')} chemprop {version('chemprop')} torch {version('torch')}")
print(f"properties returned: {len(preds)}")
missing = [name for name in ("QED", "LD50_Zhu") if name not in preds]
if missing:
    raise SystemExit(f"ADMET-AI did not return {missing}")
for name in ("QED", "LD50_Zhu"):
    value = float(preds[name])
    if not math.isfinite(value):
        raise SystemExit(f"{name} is not a number: {preds[name]!r}")
    print(f"{name}: {value}")
if abs(float(preds["QED"]) - EXPECTED_QED) > 0.01:
    raise SystemExit(f"QED {preds['QED']} differs from RDKit's {EXPECTED_QED}")

for row in csv.DictReader(open(ADMET_CSV)):
    if row.get("Property") == "LD50_Zhu":
        print("admet.csv row:", row)
