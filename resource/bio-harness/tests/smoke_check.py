#!/usr/bin/env python3
"""Self-contained syntax, schema, size, binary, and sanitization audit for resource/bio-harness."""
import json
import os
import py_compile
import re
import sys
from pathlib import Path

HARNESS_DIR = Path(__file__).resolve().parent.parent

PY_FILES = [
    HARNESS_DIR / "bio_tools.py",
    HARNESS_DIR / "deepseek_search_mcp.py",
    HARNESS_DIR / "sitecustomize.py",
    HARNESS_DIR / "pylib" / "imgfit.py",
]

FORBIDDEN_EXTS = {".so", ".pyc", ".pyd", ".whl", ".dll", ".exe", ".gz", ".zip"}
MAX_FILE_BYTES = 5 * 1024 * 1024  # 5 MB hard cap per file

FORBIDDEN_PATTERNS = [
    ("internal_mnt_path", re.compile(r"/mnt/")),
    ("internal_user", re.compile(r"\bwujianyu\b", re.I)),
    ("internal_ai4s", re.compile(r"\bai4s", re.I)),
    ("internal_ip", re.compile(r"\b10\.(?:120|140)\.\d{1,3}\.\d{1,3}\b")),
    ("internal_cluster", re.compile(r"\b(?:sensecore|pjlab|bio-smg)\b", re.I)),
    ("secret_sk_key", re.compile(r"\bsk-[A-Za-z0-9_-]{10,}\b")),
    ("inline_base64_img", re.compile(r"data:image/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{64,}")),
    ("raw_case_uuid", re.compile(
        r"61e4b666-1ee5-4046-b304-d57e183c8593|"
        r"42c84f01-44e3-49bc-b0e0-e1c5c6a4971d|"
        r"2d43e3f1-245e-45f1-a46d-94f7655ebc00|"
        r"65443aa5-dbf7-4d12-9f41-9f23b16783e0"
    )),
]

EXPECTED_CASES = [
    "case-01-cloning",
    "case-02-protocol",
    "case-03-multimodal-see",
    "case-04-patent",
]


def main() -> int:
    errors = []

    # 1. Python syntax check
    for pf in PY_FILES:
        if not pf.exists():
            errors.append(f"Missing Python file: {pf}")
            continue
        try:
            py_compile.compile(str(pf), doraise=True)
        except Exception as e:
            errors.append(f"py_compile failed for {pf.name}: {e}")
    print(f"[CHECK] py_compile verified {len(PY_FILES)} Python modules")

    # 2. Validate JSON configs & all 4 showcase trajectories
    for jf in [HARNESS_DIR / "opencode.json", HARNESS_DIR / "variant.json"]:
        try:
            json.loads(jf.read_text(encoding="utf-8"))
        except Exception as e:
            errors.append(f"Invalid JSON in {jf.name}: {e}")

    for cid in EXPECTED_CASES:
        cdir = HARNESS_DIR / "cases" / cid
        for req_name in ("README.md", "trajectory.md", "trajectory.json"):
            fp = cdir / req_name
            if not fp.exists():
                errors.append(f"Missing case file: cases/{cid}/{req_name}")
        tpath = cdir / "trajectory.json"
        if tpath.exists():
            try:
                t = json.loads(tpath.read_text(encoding="utf-8"))
                turns = t.get("turns") or []
                if len(turns) < 10:
                    errors.append(f"{cid}: expected long-horizon >=10 turns, got {len(turns)}")
                if not t.get("final_answer"):
                    errors.append(f"{cid}: missing final_answer")
                if not any(x.get("tool_calls") for x in turns):
                    errors.append(f"{cid}: no tool_calls found in turns")
                if not any(x.get("reasoning") for x in turns):
                    errors.append(f"{cid}: no reasoning trace found in turns")
                print(
                    f"[CHECK] {cid}: {len(turns)} turns "
                    f"(pri={t['metrics']['primary_requests']}, ver={t['metrics']['verifier_requests']}), "
                    f"tools={t['metrics']['total_tool_calls']}, "
                    f"size={tpath.stat().st_size / 1024:.1f} KB"
                )
            except Exception as e:
                errors.append(f"Invalid trajectory JSON in {cid}: {e}")

    # 3. Recursive binary, size, and sanitization audit
    total_files = 0
    total_bytes = 0
    self_path = Path(__file__).resolve()
    for root, dirs, files in os.walk(HARNESS_DIR):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for fn in files:
            p = Path(root) / fn
            rel = p.relative_to(HARNESS_DIR).as_posix()
            total_files += 1
            sz = p.stat().st_size
            total_bytes += sz
            if p.suffix.lower() in FORBIDDEN_EXTS:
                errors.append(f"Forbidden binary/archive file: {rel}")
            if sz > MAX_FILE_BYTES:
                errors.append(f"File exceeds 5MB cap ({sz} bytes): {rel}")
            if p.resolve() == self_path:
                continue
            try:
                txt = p.read_text(encoding="utf-8", errors="strict")
            except UnicodeDecodeError:
                errors.append(f"Non-UTF8 / binary file detected: {rel}")
                continue
            for pat_name, rx in FORBIDDEN_PATTERNS:
                m = rx.search(txt)
                if m:
                    errors.append(f"Sanitization hit [{pat_name}] in {rel}: {m.group(0)[:60]!r}")

    print(f"[CHECK] Audited {total_files} files ({total_bytes / (1024 * 1024):.2f} MB total)")

    if errors:
        print("\n[FAIL] Smoke & sanitization audit failed:")
        for e in errors:
            print("  -", e)
        return 1

    print("\n[PASS] All Python syntax, JSON schema, trajectory integrity, size, binary, and sanitization checks passed!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
