#!/usr/bin/env python3
"""Lay a showcase case out in a workspace the way the harness expects to find it.

The showcase cases under /opt/innoscale/bio-cases carry the question and its attachments as they
were given, which may include absolute paths from a recorded run (/opt/dshopt/ws/q-<id>/...) or
relative paths (including nested subdirectories such as images/...). A sandbox workspace is
somewhere else, so recorded paths are rewritten to where the attachment actually is, and relative
attachments preserve their relative paths under the workspace root.

What it writes into the workspace:

    solver-prompt.txt   the question, with any recorded attachment paths rewritten. AGENTS.md tells
                        the model to read the task from exactly this name.
    <attachments>       under the path the question names (including nested subdirectories), so
                        `read` and bio_tools.py find them.

What it deliberately does NOT write: anything outside the case's input/ directory. Evaluation
material stays out of the workspace that the agent can read.

    stage-case.py <case directory> <workspace>

The attachments are copied with shutil.copyfile, not shutil.copy: copy() follows the bytes with a
chmod to carry the mode across, and a workspace that is a COS/virtiofs mount refuses chmod with
EPERM. Only the bytes matter here, so only the bytes are copied.

Inside the image:  python /opt/innoscale/bio-harness/stage-case.py \
                       /opt/innoscale/bio-cases/<case-id> /workspace
"""

import pathlib
import re
import shutil
import sys

# The paths a recorded run's machine used, as they appear in a question.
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
    attachments = sorted(
        (
            path
            for path in source.rglob("*")
            if path.is_file() and path.relative_to(source) != pathlib.Path("prompt.txt")
        ),
        key=lambda path: path.relative_to(source),
    )

    # Every recorded path the question names, in the order it names them. One attachment each, in the
    # order they sort.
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
        staged.append(f"{attachment.relative_to(source).as_posix()} -> {target}")

    # An attachment the question names by its relative path (plain filename or nested subdirectory
    # such as images/01-...png): preserve its relative path under the workspace root.
    for attachment in attachments[len(named):]:
        rel = attachment.relative_to(source)
        target = workspace / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(attachment, target)
        staged.append(f"{rel.as_posix()} -> {target}")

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
