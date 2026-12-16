#!/usr/bin/env python3
"""Lay a showcase case out in a workspace the way the harness expects to find it.

The four cases under /opt/innoscale/bio-cases carry the question and its attachments as they were
given, which includes the absolute paths of the machine the measurement ran on
(/opt/dshopt/ws/q-<id>/...). A sandbox workspace is somewhere else, so those paths are rewritten to
where the attachment actually is, keeping the file name the question uses.

What it writes into the workspace:

    solver-prompt.txt   the question, with every attachment path rewritten. AGENTS.md tells the model
                        to read the task from exactly this name.
    <attachments>       under the path the question names, so `read` and bio_tools.py find them.

What it deliberately does NOT write: anything from the case's output/ directory. That holds the
expected answer, and a workspace is what the agent can read.

    stage-case.py <case directory> <workspace>

The attachments are copied with shutil.copyfile, not shutil.copy: copy() follows the bytes with a
chmod to carry the mode across, and a workspace that is a COS/virtiofs mount refuses chmod with
EPERM. Only the bytes matter here, so only the bytes are copied.

Inside the image:  python /opt/innoscale/bio-harness/stage-case.py \
                       /opt/innoscale/bio-cases/case-02-protocol /workspace
"""

import pathlib
import re
import shutil
import sys

# The paths the measurement's own machine used, as they appear in a question.
RECORDED = re.compile(r"/opt/dshopt/ws/q-[A-Za-z0-9]+/(?P<rest>[^\s)\"']+)")


def main() -> int:
    if len(sys.argv) != 3:
        print(__doc__.strip().splitlines()[-3].strip(), file=sys.stderr)
        print("usage: stage-case.py <case directory> <workspace>", file=sys.stderr)
        return 2
    case = pathlib.Path(sys.argv[1])
    workspace = pathlib.Path(sys.argv[2])
    source = case / "input"
    if not (source / "prompt.txt").is_file():
        print(f"stage-case: {source}/prompt.txt is missing", file=sys.stderr)
        return 1
    workspace.mkdir(parents=True, exist_ok=True)

    prompt = (source / "prompt.txt").read_text(encoding="utf-8")
    attachments = sorted(path for path in source.iterdir() if path.is_file() and path.name != "prompt.txt")

    # Every recorded path the question names, in the order it names them. One attachment each, in the
    # order they sort: a case names at most one, and this says so when that stops being true.
    named = list(dict.fromkeys(match.group(0) for match in RECORDED.finditer(prompt)))
    if len(named) > len(attachments):
        print(
            f"stage-case: the question names {len(named)} file(s) and the case carries {len(attachments)};"
            " the mapping would be a guess",
            file=sys.stderr,
        )
        return 1

    staged = []
    for recorded, attachment in zip(named, attachments):
        # Keep the name and the folder the question uses, so the question still reads as it did.
        rest = RECORDED.match(recorded).group("rest")
        target = workspace / rest
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(attachment, target)
        prompt = prompt.replace(recorded, str(target))
        staged.append(f"{attachment.name} -> {target}")

    # An attachment the question names by its plain name (case-02 says "protocol.pdf"): it goes in the
    # workspace root under its own name, which is where the model looks for it.
    for attachment in attachments[len(named):]:
        target = workspace / attachment.name
        shutil.copyfile(attachment, target)
        staged.append(f"{attachment.name} -> {target}")

    (workspace / "solver-prompt.txt").write_text(prompt, encoding="utf-8")
    print(f"staged {case.name} in {workspace}")
    print(f"  solver-prompt.txt ({len(prompt)} characters)")
    for line in staged:
        print(f"  {line}")
    if not staged:
        print("  (no attachments; the question carries its material inline)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
