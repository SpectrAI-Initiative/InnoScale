"""Read a showcase run directory and print one line per case.

Every run so far needed a throwaway parser, and each one re-learned the same two
things: the evidence is the last line of a file whose earlier lines are progress
output, and that line is prefixed with `EVIDENCE ` rather than being bare JSON.

    python3 bio_summarize.py ~/bio15-run
"""

import json
import pathlib
import sys


def evidence(path: pathlib.Path) -> dict:
    """The run's own record, from the last line that carries one.

    Progress lines come first and the record is prefixed, so neither `json.load` on
    the file nor `json.loads` on the last line works.
    """
    for line in reversed(path.read_text(encoding="utf-8").splitlines()):
        stripped = line.strip()
        if stripped.startswith("EVIDENCE") or stripped.startswith("{"):
            return json.loads(stripped[stripped.index("{"):])
    raise ValueError(f"{path.name}: no evidence line (run unfinished or crashed)")


def describe(name: str, ev: dict) -> list[str]:
    tools = ev.get("tools") or []
    main = sum(1 for t in tools if t.get("session") == "main")
    ends = [(e.get("type", "").rsplit(".", 1)[-1], e.get("session"), int(e.get("at") or 0))
            for e in (ev.get("ends") or [])]
    # `turn_s` is the wall clock for the turn; `elapsedS` has never existed and reading
    # it is how a summary ends up reporting every case as 0s.
    lines = ["%-34s %6.0fs  tools=%-3d (main %-3d child %-3d)  stalled=%-5s  %s" % (
        name, ev.get("turn_s") or 0, len(tools), main, len(tools) - main,
        ev.get("stalled"), ends)]
    if ev.get("childrenPending"):
        lines.append("%34s   ⛔ children still running: %s" % ("", ", ".join(ev["childrenPending"])))
    if ev.get("timedOut"):
        lines.append("%34s   ⛔ timed out" % "")
    if ev.get("errors"):
        lines.append("%34s   errors: %s" % ("", json.dumps(ev["errors"][:2], ensure_ascii=False)[:160]))
    if ev.get("usage"):
        lines.append("%34s   usage: %s" % ("", json.dumps(ev["usage"], ensure_ascii=False)))
    return lines


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__.strip().splitlines()[-1].strip(), file=sys.stderr)
        return 2
    root = pathlib.Path(sys.argv[1]).expanduser()
    files = sorted(root.glob("*.case.json"))
    if not files:
        print(f"no *.case.json under {root}", file=sys.stderr)
        return 2
    total, stalled, unfinished = 0.0, [], []
    for path in files:
        name = path.name[: -len(".case.json")]
        try:
            ev = evidence(path)
        except (ValueError, json.JSONDecodeError) as error:
            unfinished.append(name)
            print("%-34s %s" % (name, error))
            continue
        total += ev.get("turn_s") or 0
        if ev.get("stalled") or ev.get("timedOut"):
            stalled.append(name)
        print("\n".join(describe(name, ev)))
    print("\n%d case(s), %.0fs = %.1fh of turn time" % (len(files), total, total / 3600))
    if unfinished:
        print("unfinished: %s" % ", ".join(unfinished))
    if stalled:
        print("⛔ NOT a pass: %s" % ", ".join(stalled))
    return 1 if stalled or unfinished else 0


if __name__ == "__main__":
    sys.exit(main())
