#!/usr/bin/env python3
"""Cross-platform delivery gate verifier for InnoScale bio runtime images.

Uses ZERO host bind mounts (`docker run --rm -i --entrypoint /bin/bash <image> -s`
with UTF-8 LF-encoded scripts on stdin), so it runs identically on Windows Docker
Desktop, macOS, and Linux.

Usage:
  python3 deploy/opencode-bio/scripts/verify-image.py <image-ref> \
    [--expected-tag v2.4.3-bio17] [--check-layers] [--docker-bin docker]
"""

from __future__ import annotations

import argparse
import json
import shlex
import subprocess
import sys

PIN_BINARY_SHA256 = "7c057926209cb716e8cacc015db449a4df43d81410b24fd54fcbab6f23efa109"
EXPECTED_PIN = "v2.4.3"
EXPECTED_OPENCODE_VERSION = "2.4.3"
EXPECTED_ROOT_CHECKS = (
    "2.opencode-sha256",
    "3.opt-permissions",
    "4.bio-cases",
    "5.harness-integrity",
    "6.secret-and-leak-scan",
)
EXPECTED_OPENCODE_CHECKS = (
    "7a.opencode-python-venv",
    "7b.admet-ai-smoke",
    "7c.bio-tools-cli",
    "7d.skills-readability",
    "7e.cjk-fonts",
    "7f.cli-tools",
)


def configure_stdio() -> None:
    """Prevent UnicodeEncodeError on Windows GBK/non-UTF-8 consoles."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except OSError:
                pass


class Report:
    def __init__(self) -> None:
        self.passed = 0
        self.failed = 0

    def record(self, ok: bool, check_id: str, detail: str) -> None:
        status = "PASS" if ok else "FAIL"
        if ok:
            self.passed += 1
        else:
            self.failed += 1
        print(f"[{status}] {check_id}: {detail}")


def run_cmd(cmd: list[str], stdin_text: str | None = None, timeout: int = 180) -> subprocess.CompletedProcess[bytes]:
    input_bytes = stdin_text.replace("\r\n", "\n").encode("utf-8") if stdin_text is not None else None
    return subprocess.run(
        cmd,
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=timeout,
        check=False,
    )


def parse_marker_lines(stdout: str, report: Report) -> set[str]:
    seen: set[str] = set()
    for raw in stdout.splitlines():
        line = raw.strip()
        if line.startswith("CHECK_PASS|"):
            _, name, detail = (line.split("|", 2) + ["", ""])[:3]
            seen.add(name)
            report.record(True, name, detail)
        elif line.startswith("CHECK_FAIL|"):
            _, name, detail = (line.split("|", 2) + ["", ""])[:3]
            seen.add(name)
            report.record(False, name, detail)
    return seen


def check_metadata(docker_cmd: list[str], image: str, expected_tag: str | None, report: Report) -> dict | None:
    proc = run_cmd([*docker_cmd, "image", "inspect", image], timeout=30)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        report.record(False, "1.metadata", f"docker image inspect failed: {err}")
        return None

    info = json.loads(proc.stdout.decode("utf-8"))[0]
    labels = (info.get("Config") or {}).get("Labels") or {}
    img_id = info.get("Id", "<unknown>")
    size_bytes = int(info.get("Size", 0))
    bio_tag = labels.get("ai.innoscale.opencode.bio-tag", "")
    harness = labels.get("ai.innoscale.opencode.harness", "")
    pin = labels.get("ai.innoscale.opencode.pin", "")
    oc_ver = labels.get("ai.innoscale.opencode.version", "")

    problems: list[str] = []
    if expected_tag and bio_tag != expected_tag:
        problems.append(f"bio-tag={bio_tag!r} (expected {expected_tag!r})")
    elif not bio_tag:
        problems.append("missing label ai.innoscale.opencode.bio-tag")
    if not harness:
        problems.append("missing label ai.innoscale.opencode.harness")
    if pin != EXPECTED_PIN:
        problems.append(f"pin={pin!r} (expected {EXPECTED_PIN!r})")
    if oc_ver != EXPECTED_OPENCODE_VERSION:
        problems.append(f"opencode.version={oc_ver!r} (expected {EXPECTED_OPENCODE_VERSION!r})")

    summary = (
        f"id={img_id[:19]}.. size={size_bytes / (1024 ** 3):.2f}GiB "
        f"bio-tag={bio_tag} harness={harness} pin={pin} opencode={oc_ver}"
    )
    if problems:
        report.record(False, "1.metadata", f"{summary} | issues: {'; '.join(problems)}")
    else:
        report.record(True, "1.metadata", summary)
    return info


ROOT_CHECK_SCRIPT = r"""
set -uo pipefail
emit_pass() { printf 'CHECK_PASS|%s|%s\n' "$1" "$2"; }
emit_fail() { printf 'CHECK_FAIL|%s|%s\n' "$1" "$2"; }

# 2. Pinned OpenCode binary SHA256
got_sha="$(sha256sum /usr/local/bin/opencode 2>/dev/null | awk '{print $1}' || true)"
if [ "$got_sha" = "__PIN_SHA__" ]; then
  emit_pass "2.opencode-sha256" "matches pin ($got_sha)"
else
  emit_fail "2.opencode-sha256" "got ${got_sha:-missing}, expected __PIN_SHA__"
fi

# 3. /opt/innoscale permissions
perm_issues=()
ww="$(find /opt/innoscale \( -type f -o -type d \) -perm -0002 -print -quit 2>/dev/null || true)"
[ -z "$ww" ] || perm_issues+=("world-writable:$ww")
u1000="$(find /opt/innoscale \( -type f -o -type d \) -user 1000 -print -quit 2>/dev/null || true)"
[ -z "$u1000" ] || perm_issues+=("uid1000-owned:$u1000")
tests_perm="$(stat -c '%a' /opt/innoscale/bio-harness/tests 2>/dev/null || echo missing)"
[ "$tests_perm" = "700" ] || perm_issues+=("bio-harness/tests=$tests_perm(want 700)")
readme_perm="$(stat -c '%a' /opt/innoscale/bio-harness/README.md 2>/dev/null || echo missing)"
[ "$readme_perm" = "600" ] || perm_issues+=("bio-harness/README.md=$readme_perm(want 600)")
if [ "${#perm_issues[@]}" -eq 0 ]; then
  emit_pass "3.opt-permissions" "root-owned, zero world-writable, tests=0700, README=0600"
else
  emit_fail "3.opt-permissions" "$(IFS='; '; echo "${perm_issues[*]}")"
fi

# 4. /opt/innoscale/bio-cases strict input/-only isolation
case_issues=()
top_nondir="$(find /opt/innoscale/bio-cases -mindepth 1 -maxdepth 1 ! -type d -print 2>/dev/null | head -3 | tr '\n' ',')"
[ -z "$top_nondir" ] || case_issues+=("top-nondir:$top_nondir")
top_other="$(find /opt/innoscale/bio-cases -mindepth 1 -maxdepth 1 ! -name 'T[0-9][0-9]_*' -print 2>/dev/null | head -3 | tr '\n' ',')"
[ -z "$top_other" ] || case_issues+=("unexpected-top:$top_other")
bad_sub="$(find /opt/innoscale/bio-cases -mindepth 2 -not -path '/opt/innoscale/bio-cases/*/input' -not -path '/opt/innoscale/bio-cases/*/input/*' -print 2>/dev/null | head -3 | tr '\n' ',')"
[ -z "$bad_sub" ] || case_issues+=("non-input:$bad_sub")
forb="$(find /opt/innoscale/bio-cases \( -name 'output' -o -name 'eval_only*' -o -name 'ground_truth*' -o -name 'trajectory.*' -o -name 'v65_answer*' -o -name 'v0_baseline_answer*' -o -name 'case-0*' \) -print 2>/dev/null | head -3 | tr '\n' ',')"
[ -z "$forb" ] || case_issues+=("forbidden:$forb")
cnt=0
for c in /opt/innoscale/bio-cases/T[0-9][0-9]_*/; do
  [ -d "$c" ] || continue
  [ -s "$c/input/prompt.txt" ] || case_issues+=("empty-prompt:$(basename "$c")")
  cnt=$((cnt + 1))
done
[ "$cnt" -eq 10 ] || case_issues+=("count=$cnt(want 10)")
if [ "${#case_issues[@]}" -eq 0 ]; then
  emit_pass "4.bio-cases" "10 T01..T10 dirs, strictly input/ only, all input/prompt.txt non-empty"
else
  emit_fail "4.bio-cases" "$(IFS='; '; echo "${case_issues[*]}")"
fi

# 5. Harness syntax & integrity
syn_issues=()
bash -n /usr/local/bin/innoscale-opencode-entrypoint 2>/dev/null || syn_issues+=("entrypoint bash -n failed")
/opt/innoscale/bio-python/venv/bin/python -B -c "
import py_compile, tempfile, os
with tempfile.TemporaryDirectory() as d:
    for i, p in enumerate(['/opt/innoscale/bio-harness/bio_tools.py', '/opt/innoscale/bio-harness/tencent_search_mcp.py']):
        py_compile.compile(p, cfile=os.path.join(d, f'{i}.pyc'), doraise=True)
" 2>/dev/null || syn_issues+=("venv py_compile failed")
/usr/bin/python3 -B -c "
import py_compile, tempfile, os
with tempfile.TemporaryDirectory() as d:
    py_compile.compile('/opt/innoscale/bio-harness/tencent_search_mcp.py', cfile=os.path.join(d, '0.pyc'), doraise=True)
" 2>/dev/null || syn_issues+=("system python3 py_compile failed on tencent_search_mcp.py")
plug_cnt=0
for p in /opt/innoscale/bio-harness/plugins/*/index.js; do
  [ -f "$p" ] || continue
  plug_cnt=$((plug_cnt + 1))
  node --check "$p" >/dev/null 2>&1 || syn_issues+=("node --check failed:$(basename "$(dirname "$p")")")
done
[ "$plug_cnt" -ge 8 ] || syn_issues+=("plugins=$plug_cnt(want >=8)")
jq -e '
  (.mcp.servers.web.command[3] == "/opt/innoscale/bio-harness/tencent_search_mcp.py")
  and ((.mcp.servers.web.environment // {}) | to_entries | all((.value | type == "string") and (.value == "" or (.value | startswith("$")))))
  and (.agents | has("bioeval") and has("bioresearch") and has("verifier"))
' /opt/innoscale/bio-harness/harness-config.json >/dev/null 2>&1 || syn_issues+=("harness-config.json jq check failed")
grep -q 'bio_search=tencent' /usr/local/bin/innoscale-opencode-entrypoint 2>/dev/null \
  && grep -q 'TENCENT_WSA_@' /usr/local/bin/innoscale-opencode-entrypoint 2>/dev/null \
  || syn_issues+=("entrypoint missing tencent WSA isolation")
for fn in isRootfsScanCmd isRootfsScanEvent isForbiddenRootfsPath hasBlockedBioCasesPath isBlockedSearchQuery isTlsDisableCmd; do
  grep -q "$fn" /opt/innoscale/bio-harness/plugins/bench-guard/index.js 2>/dev/null \
    || syn_issues+=("bench-guard missing $fn")
done
if [ "${#syn_issues[@]}" -eq 0 ]; then
  emit_pass "5.harness-integrity" "entrypoint bash -n + tencent isolation, py_compile (bio_tools + tencent_search_mcp), $plug_cnt plugins node --check + bench-guard v17, harness-config.json jq ok"
else
  emit_fail "5.harness-integrity" "$(IFS='; '; echo "${syn_issues[*]}")"
fi

# 6. Zero hardcoded secrets/credentials & zero world-readable grading filename leaks
sec_out="$(/opt/innoscale/bio-python/venv/bin/python -B - <<'PY'
import pathlib, re

patterns = [
    ("tencent-ak", re.compile("AK" + "ID" + r"[A-Za-z0-9]{10,}")),
    ("innoscale-token", re.compile("sk-" + "innoscale" + r"[A-Za-z0-9_\-]*")),
    ("openai-sk", re.compile("sk-" + r"(?:proj|live|test)-[A-Za-z0-9]{16,}")),
    ("github-pat", re.compile(r"gh[pousr]_[A-Za-z0-9]{20,}")),
    ("google-key", re.compile("AI" + "za" + r"[0-9A-Za-z\-_]{20,}")),
    ("private-key", re.compile(r"BEGIN (?:RSA|EC|OPENSSH|DSA) PRIVATE KEY")),
    ("hardcoded-secret-assign", re.compile(
        r"(?:TENCENT_WSA_API_KEY|TENCENT_WSA_SECRET_KEY|TENCENTCLOUD_SECRET_KEY|INNOSCALE_RELAY_API_KEY|OPENCODE_SERVER_PASSWORD)\s*=\s*['\"]?[A-Za-z0-9/+=_\-]{12,}"
    )),
]

roots = [
    pathlib.Path("/opt/innoscale/bio-harness"),
    pathlib.Path("/opt/innoscale/bio-cases"),
    pathlib.Path("/opt/innoscale/bio-python/site"),
    pathlib.Path("/opt/innoscale/bio-python/sitecustomize.py"),
    pathlib.Path("/usr/local/bin/innoscale-opencode-entrypoint"),
]

hits = []
for r in roots:
    files = [r] if r.is_file() else [f for f in r.rglob("*") if f.is_file()]
    for f in files:
        if f.suffix in {".pyc", ".png", ".jpg", ".jpeg", ".pdf", ".xlsx", ".xls", ".xlsb", ".docx", ".zip", ".gz"}:
            continue
        try:
            txt = f.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        for label, rx in patterns:
            if rx.search(txt):
                hits.append(f"{label}@{f}")
                break

# Ensure rewritten ADMET skills carry zero legacy SCP Hub key
legacy_scp_prefix = "sk-" + "a0033dde"
for sk in ("drugsda-admet", "admet_druglikeness_report"):
    p = pathlib.Path("/opt/innoscale/skills") / sk / "SKILL.md"
    if p.is_file() and legacy_scp_prefix in p.read_text(encoding="utf-8", errors="ignore"):
        hits.append(f"legacy-scp-key@{p}")

print("; ".join(hits))
PY
)"
leak_wr="$(find /opt/innoscale/bio-harness /opt/innoscale/bio-cases /opt/innoscale/skills /opt/innoscale/bio-python/site \
  -type f -perm -0004 -print0 2>/dev/null \
  | xargs -0 -r grep -lF -e v65_answer -e v0_baseline_answer -e trajectory.md -e trajectory.json 2>/dev/null \
  | head -3 | tr '\n' ',' || true)"
if [ -z "$sec_out" ] && [ -z "$leak_wr" ]; then
  emit_pass "6.secret-and-leak-scan" "zero hardcoded credentials in /opt/innoscale & entrypoint, zero world-readable grading refs"
else
  emit_fail "6.secret-and-leak-scan" "secrets=[${sec_out:-none}] grading_refs=[${leak_wr:-none}]"
fi
"""

OPENCODE_CHECK_SCRIPT = r"""
set -uo pipefail
emit_pass() { printf 'CHECK_PASS|%s|%s\n' "$1" "$2"; }
emit_fail() { printf 'CHECK_FAIL|%s|%s\n' "$1" "$2"; }

# 7a. uid 1000 identity, venv python, core imports & .pyc count
py_res="$(PYTHONDONTWRITEBYTECODE=1 python - <<'PY' 2>&1
import importlib, os, pathlib, sys

issues = []
if os.getuid() != 1000:
    issues.append(f"uid={os.getuid()}(want 1000)")
if sys.executable != "/opt/innoscale/bio-python/venv/bin/python":
    issues.append(f"python={sys.executable}")
if "sitecustomize" not in sys.modules:
    issues.append("sitecustomize not loaded")

required = [
    "Bio", "pydna", "rdkit", "admet_ai", "chemprop", "torch", "fitz",
    "primer3", "mcp", "mcp.client.streamable_http", "fastmcp",
    "numpy", "scipy", "pandas", "matplotlib", "openpyxl", "docx", "imgfit",
]
for mod in required:
    try:
        m = importlib.import_module(mod)
        if mod == "mcp.client.streamable_http" and not hasattr(m, "streamablehttp_client"):
            issues.append("innoscale_mcp_compat missing streamablehttp_client")
    except Exception as exc:
        issues.append(f"import {mod}:{type(exc).__name__}")

pyc_count = sum(1 for _ in pathlib.Path("/opt/innoscale/bio-python/venv").rglob("*.pyc"))
if pyc_count < 700:
    issues.append(f"pyc_count={pyc_count}(<700)")

if issues:
    print("FAIL|" + "; ".join(issues))
else:
    import admet_ai, chemprop, torch
    print(f"OK|uid=1000, {len(required)} core imports ok (admet_ai={getattr(admet_ai, '__version__', 'ok')}, torch={torch.__version__}), {pyc_count} .pyc cached")
PY
)"
py_last="$(printf '%s\n' "$py_res" | grep -E '^(OK|FAIL)\|' | tail -1 || true)"
case "$py_last" in
  OK\|*)   emit_pass "7a.opencode-python-venv" "${py_last#OK|}" ;;
  FAIL\|*) emit_fail "7a.opencode-python-venv" "${py_last#FAIL|}" ;;
  *)       emit_fail "7a.opencode-python-venv" "unexpected output: $(printf '%s' "$py_res" | tail -3 | tr '\n' ' ')" ;;
esac

# 7b. ADMET-AI inference smoke test via innoscale-admet as uid 1000
admet_json="$(innoscale-admet "CCO" --only QED,LD50_Zhu 2>/dev/null || true)"
admet_check="$(python -c '
import json, math, sys
raw = sys.stdin.read().strip()
if not raw:
    print("FAIL|empty output from innoscale-admet")
    raise SystemExit(0)
data = json.loads(raw)
entry = data[0]
props = entry.get("properties", {})
units = entry.get("units", {})
qed = float(props["QED"])
ld50 = float(props["LD50_Zhu"])
assert math.isfinite(qed) and math.isfinite(ld50)
unit = units.get("LD50_Zhu", "")
assert unit == "log(1/(mol/kg))"
print(f"OK|CCO QED={qed:.4f}, LD50_Zhu={ld50:.4f} ({unit})")
' <<< "$admet_json" 2>&1 || true)"
case "$admet_check" in
  OK\|*) emit_pass "7b.admet-ai-smoke" "${admet_check#OK|}" ;;
  *)     emit_fail "7b.admet-ai-smoke" "${admet_check#FAIL|}" ;;
esac

# 7c. bio_tools.py --help as uid 1000
if python /opt/innoscale/bio-harness/bio_tools.py --help >/dev/null 2>&1; then
  emit_pass "7c.bio-tools-cli" "bio_tools.py --help exits 0 as uid 1000"
else
  emit_fail "7c.bio-tools-cli" "bio_tools.py --help failed as uid 1000"
fi

# 7d. 229 skills count & readability as uid 1000 + AGENTS.md + SCP Hub notices
skill_res="$(python - <<'PY' 2>&1
import pathlib

root = pathlib.Path("/opt/innoscale/skills")
skill_files = sorted(root.glob("*/SKILL.md"))
issues = []
if len(skill_files) < 229:
    issues.append(f"skills={len(skill_files)}(want >=229)")
unreadable = 0
marked = 0
for sf in skill_files:
    try:
        txt = sf.read_text(encoding="utf-8")
    except OSError:
        unreadable += 1
        continue
    if sf.parent.name not in ("drugsda-admet", "admet_druglikeness_report") and "scp.intern-ai.org.cn" in txt:
        if "scp-hub-unavailable" not in txt:
            issues.append(f"missing-scp-notice:{sf.parent.name}")
        else:
            marked += 1
if unreadable:
    issues.append(f"unreadable={unreadable}")
agents = pathlib.Path("/opt/innoscale/bio-harness/AGENTS.md")
if not agents.is_file() or "The task is the user's message" not in agents.read_text(encoding="utf-8"):
    issues.append("AGENTS.md conversation-task patch missing")
if issues:
    print("FAIL|" + "; ".join(issues[:5]))
else:
    print(f"OK|{len(skill_files)} skills (>=229) readable as uid 1000, scp-hub notice in {marked} skills, AGENTS.md ok")
PY
)"
case "$skill_res" in
  OK\|*) emit_pass "7d.skills-readability" "${skill_res#OK|}" ;;
  *)     emit_fail "7d.skills-readability" "${skill_res#FAIL|}" ;;
esac

# 7e. CJK fonts present (fc-list + matplotlib fontManager)
fc_noto="$(fc-list : family 2>/dev/null | grep -i noto | head -1 || true)"
mpl_cjk="$(MPLCONFIGDIR=/tmp/.matplotlib MPLBACKEND=Agg python -c '
from matplotlib import font_manager
fams = {f.name for f in font_manager.fontManager.ttflist}
need = ["Noto Sans CJK SC", "WenQuanYi Micro Hei", "Droid Sans Fallback"]
miss = [n for n in need if n not in fams]
print("OK|" + ",".join(need) if not miss else "FAIL|missing:" + ",".join(miss))
' 2>&1 || true)"
if [ -n "$fc_noto" ] && [[ "$mpl_cjk" == OK\|* ]]; then
  emit_pass "7e.cjk-fonts" "fc-list sees '$fc_noto'; matplotlib sees ${mpl_cjk#OK|}"
else
  emit_fail "7e.cjk-fonts" "fc-list='${fc_noto:-none}' matplotlib='$mpl_cjk'"
fi

# 7f. Core bio & general CLI tools present; docker absent
missing_cli=()
have_cnt=0
for tool in \
  blastn blastp hmmsearch mafft muscle clustalo fasttree needle seqtk primer3_core \
  samtools bcftools tabix bedtools bwa minimap2 fastp innoscale-admet \
  file xz make gcc g++ node npm java Rscript libreoffice soffice; do
  if command -v "$tool" >/dev/null 2>&1; then
    have_cnt=$((have_cnt + 1))
  else
    missing_cli+=("$tool")
  fi
done
docker_found=0
if command -v docker >/dev/null 2>&1; then
  docker_found=1
fi
if [ "${#missing_cli[@]}" -eq 0 ] && [ "$docker_found" -eq 0 ]; then
  emit_pass "7f.cli-tools" "all $have_cnt required CLIs on PATH; docker absent"
else
  emit_fail "7f.cli-tools" "missing=[${missing_cli[*]:-none}] docker_present=$docker_found"
fi
"""


def check_layers_local(docker_cmd: list[str], image: str, info: dict | None, report: Report) -> None:
    rootfs_layers = ((info or {}).get("RootFS") or {}).get("Layers") or []
    proc = run_cmd(
        [*docker_cmd, "history", "--no-trunc", "--format", "{{.Size}}\t{{.CreatedBy}}", image],
        timeout=30,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        report.record(False, "8.layers", f"docker history failed: {err}")
        return

    lines = [ln for ln in proc.stdout.decode("utf-8", errors="replace").splitlines() if ln.strip()]
    nonzero: list[tuple[float, str, str]] = []
    for ln in lines:
        parts = ln.split("\t", 1)
        size_str = parts[0].strip()
        cmd_str = parts[1].strip() if len(parts) > 1 else ""
        if size_str in ("0B", "0"):
            continue
        mb = parse_docker_size_mb(size_str)
        nonzero.append((mb, size_str, cmd_str[:72]))
    nonzero.sort(key=lambda x: x[0], reverse=True)
    top3 = ", ".join(f"{sz}" for _, sz, _ in nonzero[:3])
    report.record(
        True,
        "8.layers",
        f"{len(rootfs_layers)} OCI layers ({len(nonzero)} non-empty); largest uncompressed: {top3} "
        "(use pull-ccr.py --inspect-only or push-ccr.py to verify compressed OCI blobs < 150 MiB)",
    )


def parse_docker_size_mb(size_str: str) -> float:
    s = size_str.strip()
    units = [
        ("GB", 1024.0),
        ("GiB", 1024.0),
        ("MB", 1.0),
        ("MiB", 1.0),
        ("KB", 1 / 1024.0),
        ("kB", 1 / 1024.0),
        ("KiB", 1 / 1024.0),
        ("B", 1 / (1024.0 * 1024.0)),
    ]
    for suffix, mult in units:
        if s.endswith(suffix):
            try:
                return float(s[: -len(suffix)].strip()) * mult
            except ValueError:
                return 0.0
    return 0.0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Cross-platform delivery gate verifier for InnoScale bio runtime images."
    )
    parser.add_argument("image", help="Docker image reference (tag or @sha256 digest)")
    parser.add_argument(
        "--expected-tag",
        default=None,
        help="Assert label ai.innoscale.opencode.bio-tag equals this value (e.g. v2.4.3-bio17)",
    )
    parser.add_argument(
        "--check-layers",
        action="store_true",
        help="Also report local OCI layer count and top uncompressed layer sizes",
    )
    parser.add_argument(
        "--docker-bin",
        default="docker",
        help='Docker CLI command (default: docker; e.g. "sudo -n docker")',
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    args = parse_args(argv)
    docker_cmd = shlex.split(args.docker_bin)
    report = Report()

    print(f"== verifying bio runtime image: {args.image}")
    info = check_metadata(docker_cmd, args.image, args.expected_tag, report)
    if info is None:
        print(f"\nSUMMARY: {report.passed} passed, {report.failed} failed")
        return 1

    # Root-context container checks (2..6) — zero bind mounts
    root_script = ROOT_CHECK_SCRIPT.replace("__PIN_SHA__", PIN_BINARY_SHA256)
    proc_root = run_cmd(
        [*docker_cmd, "run", "--rm", "-i", "--entrypoint", "/bin/bash", args.image, "-s"],
        stdin_text=root_script,
        timeout=180,
    )
    seen_root = parse_marker_lines(proc_root.stdout.decode("utf-8", errors="replace"), report)
    missing_root = [cid for cid in EXPECTED_ROOT_CHECKS if cid not in seen_root]
    if not seen_root:
        err = proc_root.stderr.decode("utf-8", errors="replace").strip()
        report.record(False, "root-checks", f"container check produced no results (rc={proc_root.returncode}): {err}")
    elif missing_root or proc_root.returncode != 0:
        err = proc_root.stderr.decode("utf-8", errors="replace").strip()
        report.record(
            False,
            "root-checks",
            f"incomplete root check run (rc={proc_root.returncode}, missing={missing_root}): {err or 'no stderr'}",
        )

    # uid 1000 (`opencode`) runtime checks (7a..7f) — zero bind mounts
    proc_user = run_cmd(
        [*docker_cmd, "run", "--rm", "-i", "--user", "1000:1000", "--entrypoint", "/bin/bash", args.image, "-s"],
        stdin_text=OPENCODE_CHECK_SCRIPT,
        timeout=240,
    )
    seen_user = parse_marker_lines(proc_user.stdout.decode("utf-8", errors="replace"), report)
    missing_user = [cid for cid in EXPECTED_OPENCODE_CHECKS if cid not in seen_user]
    if not seen_user:
        err = proc_user.stderr.decode("utf-8", errors="replace").strip()
        report.record(False, "opencode-checks", f"uid 1000 check produced no results (rc={proc_user.returncode}): {err}")
    elif missing_user or proc_user.returncode != 0:
        err = proc_user.stderr.decode("utf-8", errors="replace").strip()
        report.record(
            False,
            "opencode-checks",
            f"incomplete uid 1000 check run (rc={proc_user.returncode}, missing={missing_user}): {err or 'no stderr'}",
        )

    if args.check_layers:
        check_layers_local(docker_cmd, args.image, info, report)

    print(f"\nSUMMARY: {report.passed} passed, {report.failed} failed")
    return 0 if report.failed == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
