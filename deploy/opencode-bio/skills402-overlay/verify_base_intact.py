#!/usr/bin/env python3
"""Prove the dependency install did not disturb the base environment.

The install passes the base image's own `pip freeze` as a constraints file, but
a constraints file is a request: pip honours it by failing the packages that
conflict, and a bug or a `--force-reinstall` slipped in later would move things
anyway. The skills share one venv with everything else in the image, so a
scikit-learn or numpy that quietly shifted under them would break skills that
worked before this layer existed -- the opposite of the point.

    python3 verify_base_intact.py /opt/innoscale/skills-deps-base-freeze.txt
"""
from __future__ import annotations

import argparse
import pathlib
import subprocess
import sys


def parse(text: str) -> dict[str, str]:
    """name -> version, normalised the way PyPI compares names."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        line = line.strip()
        if "==" in line and not line.startswith("#"):
            name, version = line.split("==", 1)
            out[name.strip().lower().replace("_", "-")] = version.strip()
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=pathlib.Path)
    args = parser.parse_args()

    before = parse(args.baseline.read_text(encoding="utf-8"))
    frozen = subprocess.run(
        [sys.executable, "-m", "pip", "freeze"],
        capture_output=True, text=True, check=True,
    ).stdout
    after = parse(frozen)

    moved = {k: (before[k], after[k]) for k in before if k in after and before[k] != after[k]}
    dropped = sorted(set(before) - set(after))

    for name, (old, new) in sorted(moved.items()):
        print(f"CHANGED {name}: {old} -> {new}", file=sys.stderr)
    for name in dropped:
        print(f"DROPPED {name}", file=sys.stderr)
    if moved or dropped:
        print(
            f"the install moved {len(moved)} and removed {len(dropped)} of the "
            f"base image's {len(before)} packages",
            file=sys.stderr,
        )
        return 1

    print(f"base environment intact: {len(before)} packages kept, {len(after) - len(before)} added")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
