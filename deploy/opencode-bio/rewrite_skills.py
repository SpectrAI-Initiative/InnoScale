"""Routes every bundled skill's SCP Hub call through the platform proxy.

The skills reach the Hub by pasting Python into the model's shell. That code used
to carry the Hub credential itself -- hard-coded in the skill, or read from a
`SCP_HUB_API_KEY` the sandbox was never given, which is why those calls returned
HTTP 401 whatever key the platform rotated to.

Both are replaced here by what the sandbox already holds: the proxy address in
INNOSCALE_SCP_BASE_URL and the Broker's short-lived INNOSCALE_RELAY_API_KEY. The
Hub key then lives only in the control plane, so rotating it is one SSM update --
no image rebuild, no skill edit -- and no sandbox can read it.

Most of /opt/innoscale/skills comes from the base image, so this runs over that
directory at build time rather than trusting the base image to be clean. Running
it twice changes nothing; `check_skills.sh` fails the build if anything is left.

    python3 rewrite_skills.py /opt/innoscale/skills
"""

import re
import sys
from pathlib import Path

HOST = "https://scp.intern-ai.org.cn/api/v1"
# The Broker gives the sandbox its token under both names (credentials.ts), but
# the image entrypoint unsets INNOSCALE_RELAY_API_KEY before it starts opencode,
# so a skill's own shell only ever sees INNOSCALE_RELAY_KEY. Read whichever is
# there: the value is the same token either way.
AUTH = ('"Authorization": "Bearer " + (os.environ.get("INNOSCALE_RELAY_API_KEY")'
        ' or os.environ["INNOSCALE_RELAY_KEY"])')
BASE = 'os.environ["INNOSCALE_SCP_BASE_URL"]'

# The note that told the reader what the key is and where to get one. The base
# image has reworded it at least twice ("The SCP Hub API Key is ..." became
# "Replace `sk-...` with your own SCP Hub API Key"), and the second wording
# pastes the live key in as the example, so match any note that mentions the key
# rather than one phrasing of it.
NOTE = re.compile(r"^> \*\*Note:\*\*[^\n]*SCP Hub API Key[^\n]*\n(?:>[^\n]*\n)*(?:\n)?", re.M)
# An earlier generation of this script warned that the Hub rejects the key. The
# call goes through the proxy now, so the warning is both stale and a Hub host.
STALE_WARNING = re.compile(
    r"^> \*\*Read this before running the code below\.\*\*[^\n]*\n(?:>[^\n]*\n)*(?:\n)?", re.M
)
# Whatever names the Hub after the rules above: prose that recounts what older
# versions of a skill did, and any link left pointing at the Hub's own site.
LEFTOVER_HOST = re.compile(r"`?(?:https?://)?scphub?\.intern-ai\.org\.cn[^\s`)\"']*`?")
HEADER = re.compile(r'"SCP-HUB-API-KEY"\s*:\s*[^,}\n]+')
CODE_URL = re.compile(r'"' + re.escape(HOST) + r'/mcp/(\d+)/([A-Za-z0-9_ -]+?)"')
PROSE_URL = re.compile(r'`' + re.escape(HOST) + r'/mcp/(\d+)/([A-Za-z0-9_ -]+?)`')
PLACEHOLDER = re.compile(r'"<your-api-key>"')
PY_BLOCK = re.compile(r"(```[a-zA-Z]*\n)")


def ensure_import_os(text: str) -> str:
    """A python block that now reads os.environ must import os."""
    parts = PY_BLOCK.split(text)
    for i, block in enumerate(parts):
        if i == 0 or not parts[i - 1].startswith("```python"):
            continue
        if "os.environ" in block and not re.search(r"^import os$", block, re.M):
            parts[i] = "import os\n" + block
    return "".join(parts)


def rewrite(text: str) -> str:
    text = NOTE.sub("", text)
    text = STALE_WARNING.sub("", text)
    text = HEADER.sub(AUTH, text)
    # A stray space inside a server name makes the Hub answer "Invalid server_name".
    text = CODE_URL.sub(lambda m: f'{BASE} + "/mcp/{m[1]}/{m[2].replace(" ", "")}"', text)
    text = PROSE_URL.sub(lambda m: f'`SCP {m[1]}/{m[2].replace(" ", "")}`', text)
    text = PLACEHOLDER.sub('""', text)
    text = LEFTOVER_HOST.sub("the SCP Hub", text)
    return ensure_import_os(text)


def main(skills_dir: str) -> int:
    changed = 0
    for path in sorted(Path(skills_dir).rglob("*.md")):
        src = path.read_text(encoding="utf-8")
        # A skill whose only trace of the Hub is a bare host in prose still has
        # to be rewritten, so the guard cannot test for the full API address.
        if "intern-ai.org.cn" not in src and "SCP-HUB-API-KEY" not in src:
            continue
        out = rewrite(src)
        if out != src:
            path.write_text(out, encoding="utf-8")
            changed += 1
    print(f"proxy routing applied to {changed} skill files")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
