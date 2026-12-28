"""Measures which SCP Hub servers answer, so update_skills.py can be re-tuned.

Runs through the platform proxy, so it needs no Hub key: INNOSCALE_SCP_BASE_URL
and INNOSCALE_RELAY_API_KEY are the sandbox's own, already in its environment.

    python3 probe_scp.py                 # the servers the bundled skills use
    python3 probe_scp.py 2 3 17          # only these

A server is OK when `initialize` returns a result. Anything else -- an isolated
target, a connect failure, no response -- means a skill needing it will fail
however well it is written, which is what UNAVAILABLE in update_skills.py says.
"""

import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

SKILLS = Path(os.environ.get("INNOSCALE_SKILLS_DIR", "/opt/innoscale/skills"))
SERVER_REF = re.compile(r'(?:/mcp/|\bSCP )(\d+)/([A-Za-z0-9_-]+)')
INIT = json.dumps({
    "jsonrpc": "2.0", "id": 1, "method": "initialize",
    "params": {"protocolVersion": "2024-11-05", "capabilities": {},
               "clientInfo": {"name": "probe", "version": "1.0"}},
}).encode()


def servers() -> dict[int, str]:
    found: dict[int, str] = {}
    for path in sorted(SKILLS.rglob("SKILL.md")):
        for num, name in SERVER_REF.findall(path.read_text(encoding="utf-8")):
            found.setdefault(int(num), name)
    return found


def probe(base: str, token: str, num: int, name: str) -> str:
    request = urllib.request.Request(
        f"{base.rstrip('/')}/mcp/{num}/{name}", data=INIT, method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                 "Accept": "application/json, text/event-stream"},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = response.read(4096).decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        return f"HTTP {error.code}"
    except Exception as error:
        return f"{type(error).__name__}"
    if '"result"' in body:
        return "OK"
    match = re.search(r'"message"\s*:\s*"([^"]{0,60})', body)
    return match.group(1) if match else body[:60]


def main(argv: list[str]) -> int:
    base = os.environ.get("INNOSCALE_SCP_BASE_URL", "").strip()
    token = os.environ.get("INNOSCALE_RELAY_API_KEY", "").strip()
    if not base or not token:
        print("INNOSCALE_SCP_BASE_URL and INNOSCALE_RELAY_API_KEY must be set", file=sys.stderr)
        return 2
    found = servers()
    wanted = [int(a) for a in argv] if argv else sorted(found)
    bad = []
    for num in wanted:
        name = found.get(num)
        if not name:
            print(f"{num:>3}  (no skill references this server)")
            continue
        verdict = probe(base, token, num, name)
        print(f"{num:>3}/{name:<32} {verdict}")
        if verdict != "OK":
            bad.append(num)
    print(f"\n{len(wanted) - len(bad)}/{len(wanted)} answered; UNAVAILABLE = {bad}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
