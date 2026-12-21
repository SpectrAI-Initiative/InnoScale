"""Rewrites the one line of the research method that names the task file.

Evaluation runs save the question as ./solver-prompt.txt; a conversation does
not, and a workspace that once held an evaluation case keeps a stale file. The
patched line makes the user's message the task. A second run changes nothing.

v2.4.3-bio17 carries this line already, so on that base the script is a no-op.
It stays for an older base and because the build must not depend on which.
"""

import sys
from pathlib import Path

BEFORE = "- Task text is in `./solver-prompt.txt`; attachments and images use the task's names."
AFTER = (
    "- The task is the user's message. An evaluation run also saves it as `./solver-prompt.txt` "
    "(read that file only when the user's message points to it); attachments and images use the task's names."
)


def main(path: str) -> int:
    file = Path(path)
    text = file.read_text(encoding="utf-8")
    if AFTER in text:
        return 0
    if text.count(BEFORE) != 1:
        print(f"cannot find the task-file line to patch in {path}", file=sys.stderr)
        return 1
    file.write_text(text.replace(BEFORE, AFTER), encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
