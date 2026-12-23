"""Marks the bundled skills whose SCP Hub servers are currently unreachable.

Skills reach the Hub through the platform proxy, so a credential is never the
problem any more. What does still fail is a Hub server the upstream platform has
isolated or that does not answer: a call to one of those returns a JSON-RPC
error however well the request was formed.

The notice is per server, not blanket -- most Hub servers answer -- so a skill is
only marked when a server it needs is on UNAVAILABLE. Re-measure with
`probe_scp.py` and edit that set when the upstream recovers. Running this twice
adds nothing.
"""

import re
import sys
from pathlib import Path

# Measured 2026-12-21 against the Hub. id -> why it fails.
UNAVAILABLE = {
    1: "isolated upstream",
    2: "isolated upstream",
    3: "no response",
    17: "isolated upstream",
    29: "isolated upstream",
    30: "isolated upstream",
    31: "isolated upstream",
    33: "isolated upstream",
    36: "isolated upstream",
}

MARKER = "<!-- innoscale: scp-server-unavailable -->"
COMMAND = '`innoscale-admet "<SMILES>"`'
ADMET_TOOLS = ("pred_mol_admet", "pred_molecule_admet")
# Rewritten to run locally; they mention a server only to say not to use it.
REWRITTEN = {"drugsda-admet", "admet_druglikeness_report"}
# `os.environ[...] + "/mcp/2/Name"` in code, and `SCP 2/Name` in prose.
SERVER_REF = re.compile(r'(?:/mcp/|\bSCP )(\d+)/')


def notice_for(ids: list[int], text: str) -> str:
    listed = ", ".join(f"{i} ({UNAVAILABLE[i]})" for i in ids)
    body = (
        f"{MARKER}\n> **Read this before running the code below.** It needs SCP server(s) "
        f"{listed}, which are not answering right now, so the call fails whatever it sends. "
        "Prefer a local library: RDKit, ADMET-AI (`admet_ai`), Biopython, pandas, numpy and "
        "scipy are installed. Do not run `pip install` for what they already provide.\n"
    )
    if any(tool in text for tool in ADMET_TOOLS):
        body += (
            f">\n> **ADMET, QED or LD50 properties**: computed locally by {COMMAND}, which prints "
            "every ADMET-AI property with its unit (pass `--only QED,LD50_Zhu` for a few). RDKit "
            "supplies the other descriptors. A tool with no local equivalent cannot be used; say "
            "so in the answer instead of retrying.\n"
        )
    return body


def add_notice(path: Path) -> bool:
    if path.parent.name in REWRITTEN:
        return False
    text = path.read_text(encoding="utf-8")
    if MARKER in text:
        return False
    needed = sorted({int(n) for n in SERVER_REF.findall(text)} & UNAVAILABLE.keys())
    if not needed:
        return False
    notice = notice_for(needed, text)
    if not text.startswith("---"):
        path.write_text(notice + text, encoding="utf-8")
        return True
    end = text.find("\n---", 3)
    if end < 0:
        return False
    end = text.index("\n", end + 1)
    path.write_text(text[: end + 1] + notice + text[end + 1 :], encoding="utf-8")
    return True


def main(skills_dir: str) -> int:
    changed = sum(1 for path in sorted(Path(skills_dir).rglob("*.md")) if add_notice(path))
    print(f"unavailable-server notice added to {changed} skill files")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
