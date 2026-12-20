#!/usr/bin/env python3
"""Self-contained syntax, schema, size, binary, asset, and sanitization audit for resource/bio-harness."""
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
    HARNESS_DIR / "tencent_search_mcp.py",
    HARNESS_DIR / "sitecustomize.py",
    HARNESS_DIR / "pylib" / "imgfit.py",
    HARNESS_DIR / "stage-case.py",
]

FORBIDDEN_EXTS = {".so", ".pyc", ".pyd", ".whl", ".dll", ".exe", ".gz", ".zip"}
ALLOWED_INPUT_BINARY_EXTS = {".pdf", ".png"}
MAX_FILE_BYTES = 5 * 1024 * 1024  # 5 MB hard cap per file

FORBIDDEN_PATTERNS = [
    ("internal_mnt_path", re.compile(r"/mnt/")),
    ("internal_user", re.compile(r"\bwujianyu\b", re.I)),
    ("internal_ai4s", re.compile(r"\bai4s", re.I)),
    ("internal_ip", re.compile(r"\b10\.(?:120|140)\.\d{1,3}\.\d{1,3}\b")),
    ("internal_cluster", re.compile(r"\b(?:sensecore|pjlab|bio-smg)\b", re.I)),
    ("secret_sk_key", re.compile(r"\bsk-[A-Za-z0-9_-]{10,}\b")),
    ("inline_base64_img", re.compile(r"data:image/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]{64,}")),
]

EXPECTED_CASES = [
    "T01_lab_seqqa2_gibson_retrieve",
    "T02_lab_seqqa2_complexity_inject",
    "T03_lab_cloning_goldengate_file",
    "T04_lab_protocolqa2_pdf_file",
    "T05_lab_patentqa_inject",
    "T06_lab_litqa3_inject",
    "T07_see_biophysics_single",
    "T08_see_molcell_rgba_multi",
    "T09_see_immunology_5opt_rgba",
    "T10_see_structbio_blot_multi",
]


def is_allowed_case_input_binary(rel_posix: str, suffix: str) -> bool:
    if suffix.lower() not in ALLOWED_INPUT_BINARY_EXTS:
        return False
    parts = rel_posix.split("/")
    if len(parts) == 4 and parts[0] == "cases" and parts[1] in EXPECTED_CASES and parts[2] == "input":
        return True
    if len(parts) == 5 and parts[0] == "cases" and parts[1] in EXPECTED_CASES and parts[2] == "input" and parts[3] == "images":
        return True
    return False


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

    # 2. Validate JSON configs & all 10 representative cases
    for jf in [
        HARNESS_DIR / "opencode.json",
        HARNESS_DIR / "harness-config.json",
        HARNESS_DIR / "variant.json",
        HARNESS_DIR / "cases" / "cases_manifest.json",
    ]:
        try:
            json.loads(jf.read_text(encoding="utf-8"))
        except Exception as e:
            errors.append(f"Invalid JSON in {jf.name}: {e}")

    for meta_md in ("README.md", "eval_10_samples.md"):
        mp = HARNESS_DIR / "cases" / meta_md
        if not mp.exists() or mp.stat().st_size == 0:
            errors.append(f"Missing or empty cases/{meta_md}")

    manifest_path = HARNESS_DIR / "cases" / "cases_manifest.json"
    manifest_by_id = {}
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest_ids = [item.get("case_id") for item in manifest if isinstance(item, dict)]
        if manifest_ids != EXPECTED_CASES:
            errors.append(f"cases_manifest.json case_ids mismatch: got {manifest_ids}")
        for item in manifest:
            if isinstance(item, dict) and item.get("case_id"):
                manifest_by_id[item["case_id"]] = item

    for cid in EXPECTED_CASES:
        cdir = HARNESS_DIR / "cases" / cid
        for req_rel in (
            "input/prompt.txt",
            "eval_only/ground_truth.json",
            "eval_only/v0_baseline_answer.md",
            "eval_only/v65_answer.md",
        ):
            fp = cdir / req_rel
            if not fp.exists() or fp.stat().st_size == 0:
                errors.append(f"Missing or empty case file: cases/{cid}/{req_rel}")

        gt_path = cdir / "eval_only" / "ground_truth.json"
        if gt_path.exists():
            try:
                json.loads(gt_path.read_text(encoding="utf-8"))
            except Exception as e:
                errors.append(f"Invalid ground_truth.json in {cid}: {e}")

        item = manifest_by_id.get(cid, {})
        input_files = item.get("input_files") or []
        for rel_in in input_files:
            fp = cdir / "input" / rel_in
            if not fp.exists() or fp.stat().st_size == 0:
                errors.append(f"{cid}: declared input_file missing or empty: input/{rel_in}")
        prompt_sz = (cdir / "input" / "prompt.txt").stat().st_size if (cdir / "input" / "prompt.txt").exists() else 0
        print(f"[CHECK] {cid}: prompt={prompt_sz} B, inputs={len(input_files)}")

    # Verify required PDF/PNG magic bytes
    t04_pdf = HARNESS_DIR / "cases" / "T04_lab_protocolqa2_pdf_file" / "input" / "protocol.pdf"
    if not t04_pdf.exists() or not t04_pdf.read_bytes().startswith(b"%PDF-"):
        errors.append("T04_lab_protocolqa2_pdf_file/input/protocol.pdf missing or invalid PDF header")

    for cid in EXPECTED_CASES[6:]:
        pngs = list((HARNESS_DIR / "cases" / cid / "input" / "images").glob("*.png"))
        if not pngs:
            errors.append(f"{cid}: missing PNG under input/images/")
        for png in pngs:
            if not png.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"):
                errors.append(f"{cid}: invalid PNG header in {png.name}")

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
            if is_allowed_case_input_binary(rel, p.suffix):
                continue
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

    print("\n[PASS] All Python syntax, JSON schema, full input/output/asset integrity, size, binary, and sanitization checks passed!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
