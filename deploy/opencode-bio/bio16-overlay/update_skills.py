"""Adds a notice to every bundled skill that calls the SCP Hub.

The skills under /opt/innoscale/skills reach remote tools through
`scp.intern-ai.org.cn` with an API key hard-coded in each skill. The hub now
rejects that key, so the sample code fails with HTTP 401. This inserts a short
notice after the front matter of each affected skill, pointing the model at the
libraries the image already carries. Running it twice adds nothing.
"""

import sys
from pathlib import Path

HUB = "scp.intern-ai.org.cn"
MARKER = "<!-- innoscale: scp-hub-unavailable -->"
COMMAND = '`innoscale-admet "<SMILES>"`'
NOTICE = f"""{MARKER}
> **Read this before running the code below.** It calls the SCP Hub (`{HUB}`) with an API key that the hub rejects, so it fails with HTTP 401 unless the environment carries a valid key in `SCP_HUB_API_KEY`. Look for a local library first: RDKit, ADMET-AI (`admet_ai`, see the `drugsda-admet` skill), Biopython, pandas, numpy and scipy are installed. Do not run `pip install` for what they already provide.
"""
ADMET_TOOLS = ("pred_mol_admet", "pred_molecule_admet")
# Skills this image rewrote to run locally; they only mention the hub to say not to use it.
REWRITTEN = {"drugsda-admet", "admet_druglikeness_report"}
ADMET_NOTICE = f"""{MARKER}
> **Read this before running the code below.** It calls the SCP Hub (`{HUB}`) with an API key that the hub rejects, so it fails with HTTP 401 unless the environment carries a valid key in `SCP_HUB_API_KEY`. Do not run `pip install`.
>
> **ADMET, QED or LD50 properties**: they are computed locally by one command, {COMMAND}, which prints every ADMET-AI property with its unit (pass `--only QED,LD50_Zhu` for a few). RDKit supplies the other descriptors. Without a valid key, a tool with no local equivalent cannot be used; say so in the answer instead of retrying.
"""


def add_notice(path: Path) -> bool:
    if path.parent.name in REWRITTEN:
        return False
    text = path.read_text(encoding="utf-8")
    if HUB not in text or MARKER in text:
        return False
    notice = ADMET_NOTICE if any(tool in text for tool in ADMET_TOOLS) else NOTICE
    if not text.startswith("---"):
        path.write_text(notice + text, encoding="utf-8", newline="\n")
        return True
    end = text.find("\n---", 3)
    if end < 0:
        return False
    end = text.index("\n", end + 1)
    path.write_text(text[: end + 1] + notice + text[end + 1 :], encoding="utf-8", newline="\n")
    return True


def main(skills_dir: str) -> int:
    changed = 0
    for path in sorted(Path(skills_dir).rglob("*.md")):
        if add_notice(path):
            changed += 1
    print(f"scp-hub notice added to {changed} skill files")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
