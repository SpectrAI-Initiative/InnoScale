#!/usr/bin/env python3
"""Cross-platform builder for InnoScale bio OpenCode runtime images.

Stages a clean temporary Docker build context from:
  - <repo>/resource/bio-harness/
  - <repo>/skills/
  - <repo>/deploy/opencode-bio/

Normalizes text/script/config files to LF so Windows checkouts never break
Linux containers, validates harness syntax and strict `cases/T01..T10/input/`
isolation before invoking `DOCKER_BUILDKIT=1 docker build`, and always cleans
up the temporary staging directory (never polluting the git working tree).

Modes:
  --mode bio17 (default)
      Builds Dockerfile.bio17 on top of --base-image
      (default: ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio15).
  --mode full
      Rebuilds from the v2.4.3 pin digest -> local v2.4.3-bio15 via Dockerfile.bio15
      -> final image via Dockerfile.bio17.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pathlib
import py_compile
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile

DEFAULT_PIN_BASE = (
    "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime"
    "@sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec"
)
DEFAULT_BIO15_BASE = "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio15"
DEFAULT_BIO_TAG = "v2.4.3-bio17"
DEFAULT_TAG = "innoscale-opencode-runtime:v2.4.3-bio17"
DEFAULT_PIP_INDEX = "https://pypi.tuna.tsinghua.edu.cn/simple"
DEFAULT_TORCH_WHEELS = "https://mirrors.aliyun.com/pytorch-wheels/cpu/"
LOCAL_BIO15_INTERMEDIATE_TAG = "innoscale-opencode-runtime:v2.4.3-bio15-local"
RELEASE_BIO_TAG_RE = re.compile(r"^v\d+\.\d+\.\d+-bio[0-9A-Za-z._-]*$")
EXPECTED_ENTRYPOINT_BIO17_SHA256 = (
    "e773f8addc5ceb2c1a709b23af8ef66fecf9953963da83ae50da1b24cf6430c3"
)

TEXT_EXTENSIONS = {
    ".sh", ".py", ".js", ".mjs", ".cjs", ".ts", ".json", ".jsonc",
    ".md", ".txt", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf",
    ".csv", ".tsv", ".r", ".R", ".sql", ".css", ".html", ".xml", ".pth",
}
TEXT_FILENAMES = {
    "Dockerfile", "Dockerfile.bio15", "Dockerfile.bio17",
    "innoscale-admet", "Makefile", "LICENSE",
}
CASE_DIR_RE = re.compile(r"^T\d\d_.+")
FORBIDDEN_CASE_NAMES = (
    "output",
    "eval_only",
    "ground_truth",
    "case-0",
    "trajectory.md",
    "trajectory.json",
    "v65_answer",
    "v0_baseline_answer",
)


def configure_stdio() -> None:
    """Prevent UnicodeEncodeError on Windows GBK/non-UTF-8 consoles."""
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except OSError:
                pass


def is_text_file(path: pathlib.Path) -> bool:
    if path.name in TEXT_FILENAMES or path.name.startswith("Dockerfile"):
        return True
    if path.suffix.lower() in TEXT_EXTENSIONS:
        return True
    return False


def copy_file_normalized(src: pathlib.Path, dst: pathlib.Path, force_lf: bool = False) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    raw = src.read_bytes()
    if (force_lf or is_text_file(src)) and b"\x00" not in raw:
        raw = raw.replace(b"\r\n", b"\n")
    dst.write_bytes(raw)


def copy_tree_normalized(
    src_dir: pathlib.Path,
    dst_dir: pathlib.Path,
    skip_dirs: set[str] | None = None,
) -> int:
    skip = skip_dirs or set()
    count = 0
    for root, dirs, files in os.walk(src_dir):
        dirs[:] = sorted(d for d in dirs if d not in skip)
        root_path = pathlib.Path(root)
        rel_root = root_path.relative_to(src_dir)
        (dst_dir / rel_root).mkdir(parents=True, exist_ok=True)
        for fname in sorted(files):
            src_file = root_path / fname
            dst_file = dst_dir / rel_root / fname
            copy_file_normalized(src_file, dst_file)
            count += 1
    return count


def stage_cases_input_only(cases_src: pathlib.Path, cases_dst: pathlib.Path) -> int:
    if not cases_src.is_dir():
        raise RuntimeError(f"missing cases directory: {cases_src}")
    cases_dst.mkdir(parents=True, exist_ok=True)
    staged = 0
    for entry in sorted(cases_src.iterdir()):
        if not entry.is_dir() or not CASE_DIR_RE.match(entry.name):
            continue
        input_dir = entry / "input"
        if not input_dir.is_dir():
            raise RuntimeError(f"case {entry.name} is missing input/ directory")
        copy_tree_normalized(input_dir, cases_dst / entry.name / "input", skip_dirs={"__pycache__"})
        staged += 1
    return staged


def find_working_bash() -> str | None:
    candidates: list[str] = []
    git_bin = shutil.which("git")
    if git_bin:
        git_path = pathlib.Path(git_bin).resolve()
        for parent in git_path.parents:
            for rel in ("usr/bin/bash.exe", "bin/bash.exe", "usr/bin/bash", "bin/bash"):
                cand = parent / rel
                if cand.is_file():
                    candidates.append(str(cand))
    path_bash = shutil.which("bash")
    if path_bash:
        candidates.append(path_bash)

    seen: set[str] = set()
    for cand in candidates:
        if cand in seen:
            continue
        seen.add(cand)
        try:
            proc = subprocess.run(
                [cand, "-c", "true"],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=5,
                check=False,
            )
            if proc.returncode == 0:
                return cand
        except (OSError, subprocess.SubprocessError):
            continue
    return None


def check_bash_syntax(
    script_path: pathlib.Path,
    bash_bin: str | None,
    docker_cmd: list[str],
    base_image: str,
) -> str:
    data = script_path.read_bytes()
    if bash_bin:
        proc = subprocess.run(
            [bash_bin, "-n"],
            input=data,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", errors="replace").strip()
            raise RuntimeError(f"bash -n failed on {script_path.name}: {err}")
        return f"local bash ({bash_bin})"

    # Fallback: if a local Linux image is available in Docker, validate via stdin without bind mounts.
    for candidate_img in (base_image, "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17"):
        probe = subprocess.run(
            [*docker_cmd, "image", "inspect", candidate_img],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if probe.returncode == 0:
            proc = subprocess.run(
                [*docker_cmd, "run", "--rm", "-i", "--entrypoint", "/bin/bash", candidate_img, "-n"],
                input=data,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
                check=False,
            )
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"docker bash -n failed on {script_path.name}: {err}")
            return f"docker bash -n ({candidate_img})"

    return "skipped (no local bash or cached Linux image; enforced during docker build)"


def rmtree_force(path: pathlib.Path) -> None:
    """Remove a directory tree reliably on Windows even if files are marked read-only."""
    def _handle_readonly(func, p, _exc_info):
        try:
            os.chmod(p, stat.S_IWRITE | stat.S_IREAD)
            func(p)
        except OSError:
            pass

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=_handle_readonly)
    else:
        shutil.rmtree(path, onerror=_handle_readonly)


def check_node_plugins(
    plugin_entries: list[pathlib.Path],
    staging: pathlib.Path,
    docker_cmd: list[str],
    base_image: str,
) -> str:
    node_bin = shutil.which("node")
    if node_bin:
        for p in plugin_entries:
            proc = subprocess.run(
                [node_bin, "--check", str(p)],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
            )
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"node --check failed on {p.relative_to(staging)}: {err}")
        return f"local node ({node_bin})"

    # Fallback: validate inside a cached Linux Docker image carrying `node` (zero bind mounts).
    for candidate_img in (
        base_image,
        "ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3-bio17",
    ):
        probe = subprocess.run(
            [*docker_cmd, "image", "inspect", candidate_img],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        if probe.returncode != 0:
            continue
        has_node = subprocess.run(
            [*docker_cmd, "run", "--rm", "--entrypoint", "/bin/sh", candidate_img, "-c", "command -v node >/dev/null 2>&1"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=20,
            check=False,
        )
        if has_node.returncode != 0:
            continue
        for p in plugin_entries:
            proc = subprocess.run(
                [
                    *docker_cmd, "run", "--rm", "-i", "--entrypoint", "/bin/sh", candidate_img,
                    "-c", "cat >/tmp/plugin-check.mjs && node --check /tmp/plugin-check.mjs",
                ],
                input=p.read_bytes(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=30,
                check=False,
            )
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"docker node --check failed on {p.relative_to(staging)}: {err}")
        return f"docker node --check ({candidate_img})"

    return "skipped (no local node or cached node image; enforced during Dockerfile.bio17 build)"


def validate_staging(
    staging: pathlib.Path,
    deploy_dir: pathlib.Path,
    mode: str,
    docker_cmd: list[str],
    base_image: str,
) -> None:
    print("== running pre-build validations")

    # 1. LF check across staged text/script/config files and Dockerfiles
    lf_targets: list[pathlib.Path] = [
        deploy_dir / "Dockerfile.bio15",
        deploy_dir / "Dockerfile.bio17",
        staging / "entrypoint.bio17.sh",
    ]
    if (staging / "bio-software.sh").is_file():
        lf_targets.append(staging / "bio-software.sh")
    if (staging / "entrypoint.sh").is_file():
        lf_targets.append(staging / "entrypoint.sh")
    for sub in ("harness", "bio16-overlay"):
        for f in sorted((staging / sub).rglob("*")):
            if f.is_file() and is_text_file(f):
                lf_targets.append(f)

    crlf_files: list[str] = []
    for f in lf_targets:
        if b"\r\n" in f.read_bytes():
            crlf_files.append(str(f))
    if crlf_files:
        raise RuntimeError("CRLF line endings detected in: " + ", ".join(crlf_files[:5]))
    print(f"   [PASS] LF line endings verified across {len(lf_targets)} files")

    # 2. Check entrypoint.bio17.sh SHA256 (informational note if customized)
    ep_sha = hashlib.sha256((staging / "entrypoint.bio17.sh").read_bytes()).hexdigest()
    ep_note = "matches v2.4.3-bio17 pin" if ep_sha == EXPECTED_ENTRYPOINT_BIO17_SHA256 else "customized"
    print(f"   [INFO] entrypoint.bio17.sh sha256={ep_sha[:16]}... ({ep_note})")

    # 3. bash -n on shell scripts
    bash_bin = find_working_bash()
    sh_targets = [staging / "entrypoint.bio17.sh", staging / "bio16-overlay" / "check_skills.sh"]
    if (staging / "bio-software.sh").is_file():
        sh_targets.append(staging / "bio-software.sh")
    for sh_file in sh_targets:
        method = check_bash_syntax(sh_file, bash_bin, docker_cmd, base_image)
        print(f"   [PASS] bash -n {sh_file.name} ({method})")

    # 4. node --check on all 8 plugins (local node -> cached Docker node -> enforced in Dockerfile.bio17)
    plugins_dir = staging / "harness" / "plugins"
    plugin_entries = sorted(plugins_dir.glob("*/index.js"))
    if len(plugin_entries) != 8:
        raise RuntimeError(f"expected 8 plugins under {plugins_dir}, found {len(plugin_entries)}")
    node_method = check_node_plugins(plugin_entries, staging, docker_cmd, base_image)
    print(f"   [PASS] node --check for all {len(plugin_entries)} plugins ({node_method})")

    # 5. py_compile on staged Python files (output to temporary pyc dir so staging stays clean)
    py_targets = [
        staging / "harness" / "bio_tools.py",
        staging / "harness" / "tencent_search_mcp.py",
        staging / "harness" / "deepseek_search_mcp.py",
        staging / "harness" / "stage-case.py",
        staging / "bio16-overlay" / "check_admet.py",
        staging / "bio16-overlay" / "innoscale_mcp_compat.py",
        staging / "bio16-overlay" / "patch_harness.py",
        staging / "bio16-overlay" / "update_skills.py",
        staging / "bio16-overlay" / "innoscale-admet",
    ]
    if mode == "full":
        py_targets.append(staging / "bio-python" / "sitecustomize.py")
        py_targets.extend(sorted((staging / "bio-python" / "site").glob("*.py")))
    with tempfile.TemporaryDirectory(prefix="innoscale_pyc_") as pyc_tmp:
        for idx, py_file in enumerate(py_targets):
            if not py_file.is_file():
                raise RuntimeError(f"expected Python file missing from staging: {py_file}")
            py_compile.compile(str(py_file), cfile=os.path.join(pyc_tmp, f"{idx}.pyc"), doraise=True)
    print(f"   [PASS] py_compile passed for {len(py_targets)} Python files")

    # 6. harness-config.json schema / contract sanity
    cfg_path = staging / "harness" / "harness-config.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
    web_cmd = cfg.get("mcp", {}).get("servers", {}).get("web", {}).get("command", [])
    if len(web_cmd) < 4 or web_cmd[3] != "/opt/innoscale/bio-harness/tencent_search_mcp.py":
        raise RuntimeError(f"unexpected mcp.servers.web.command in harness-config.json: {web_cmd!r}")
    for agent_name in ("bioeval", "bioresearch", "verifier"):
        if agent_name not in (cfg.get("agents") or {}):
            raise RuntimeError(f"missing agent {agent_name!r} in harness-config.json")
    print("   [PASS] harness-config.json validated (mcp.servers.web + bioeval/bioresearch/verifier)")

    # 7. Strict cases/ input/-only check (zero answer / eval_only leakage)
    cases_dir = staging / "cases"
    top_entries = sorted(cases_dir.iterdir())
    if len(top_entries) != 10:
        raise RuntimeError(f"expected exactly 10 case directories in staging/cases, got {len(top_entries)}")
    for cdir in top_entries:
        if not cdir.is_dir() or not CASE_DIR_RE.match(cdir.name):
            raise RuntimeError(f"unexpected top-level entry in staging/cases: {cdir.name}")
        children = sorted(cdir.iterdir())
        if [c.name for c in children] != ["input"] or not (cdir / "input").is_dir():
            raise RuntimeError(f"case {cdir.name} must contain ONLY input/, found {[c.name for c in children]}")
        prompt = cdir / "input" / "prompt.txt"
        if not prompt.is_file() or prompt.stat().st_size == 0:
            raise RuntimeError(f"missing or empty {cdir.name}/input/prompt.txt")
    for p in cases_dir.rglob("*"):
        rel = p.relative_to(cases_dir).as_posix()
        lower = rel.lower()
        for bad in FORBIDDEN_CASE_NAMES:
            if bad in lower:
                raise RuntimeError(f"forbidden evaluation/answer path in staging/cases: {rel}")
    print("   [PASS] cases/ verified: 10 T01..T10 dirs, strictly input/ only, zero answer files")

    if mode == "full":
        skill_md_count = len(list((staging / "skills").glob("*/SKILL.md")))
        if skill_md_count < 200:
            raise RuntimeError(f"expected >= 200 skills in staging/skills, got {skill_md_count}")
        print(f"   [PASS] skills/ staged: {skill_md_count} skills")


def format_cmd(cmd: list[str]) -> str:
    return " ".join(shlex.quote(arg) for arg in cmd)


def resolve_bio_tag(image_ref: str, explicit_bio_tag: str | None) -> tuple[str, str | None]:
    """Determine the ai.innoscale.opencode.bio-tag label value.

    Priority:
      1. Explicit `--bio-tag` flag if supplied.
      2. The `:tag` suffix of `--tag` when it matches a release tag (`vX.Y.Z-bio*`).
      3. Default `v2.4.3-bio17` (e.g. for local test tags like `bio17-repro-audit:test`
         or untagged references like `registry:5000/img`), with an informational note.
    """
    if explicit_bio_tag:
        return explicit_bio_tag.strip(), None
    last_segment = image_ref.rsplit("/", 1)[-1]
    if ":" in last_segment:
        suffix = last_segment.rsplit(":", 1)[1]
        if RELEASE_BIO_TAG_RE.match(suffix):
            return suffix, None
        return (
            DEFAULT_BIO_TAG,
            f"--tag suffix {suffix!r} is not a v*-bio* release tag; "
            f"stamping label BIO_TAG={DEFAULT_BIO_TAG} (pass --bio-tag to override)",
        )
    return (
        DEFAULT_BIO_TAG,
        f"--tag has no explicit :tag; stamping label BIO_TAG={DEFAULT_BIO_TAG} (pass --bio-tag to override)",
    )


def inspect_built_image(docker_cmd: list[str], tag: str) -> None:
    proc = subprocess.run(
        [*docker_cmd, "image", "inspect", tag],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
    )
    info = json.loads(proc.stdout)[0]
    labels = (info.get("Config") or {}).get("Labels") or {}
    size_bytes = int(info.get("Size", 0))
    print("\n== built image summary")
    print(f"   tag       : {tag}")
    print(f"   image id  : {info.get('Id')}")
    print(f"   size      : {size_bytes:,} bytes ({size_bytes / (1024 ** 3):.2f} GiB)")
    print(f"   bio-tag   : {labels.get('ai.innoscale.opencode.bio-tag', '<unset>')}")
    print(f"   harness   : {labels.get('ai.innoscale.opencode.harness', '<unset>')}")
    print(f"   pin       : {labels.get('ai.innoscale.opencode.pin', '<unset>')}")
    print(f"   opencode  : {labels.get('ai.innoscale.opencode.version', '<unset>')}")
    print(f"   bio-adds  : {labels.get('ai.innoscale.opencode.bio-adds', '<unset>')}")


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Build InnoScale bio OpenCode runtime images in a clean temporary context."
    )
    parser.add_argument(
        "--mode",
        choices=("bio17", "full"),
        default="bio17",
        help="bio17: incremental build on v2.4.3-bio15 (default); full: rebuild from v2.4.3 pin -> bio15 -> bio17",
    )
    parser.add_argument(
        "--tag",
        default=DEFAULT_TAG,
        help=f"Target local Docker image tag (default: {DEFAULT_TAG})",
    )
    parser.add_argument(
        "--bio-tag",
        default=None,
        help=f"Override OCI label ai.innoscale.opencode.bio-tag (defaults to release :v*-bio* suffix of --tag, else {DEFAULT_BIO_TAG})",
    )
    parser.add_argument(
        "--base-image",
        default=None,
        help="Optional override for the starting base image",
    )
    parser.add_argument(
        "--pip-index-url",
        default=DEFAULT_PIP_INDEX,
        help=f"PyPI index URL (default: {DEFAULT_PIP_INDEX})",
    )
    parser.add_argument(
        "--torch-wheels",
        default=DEFAULT_TORCH_WHEELS,
        help=f"PyTorch CPU wheel index URL (default: {DEFAULT_TORCH_WHEELS})",
    )
    parser.add_argument(
        "--with-bio-software",
        choices=("0", "1"),
        default="1",
        help="For --mode full: install bio CLI tools, CJK fonts, rdkit, mcp/fastmcp, pydna (default: 1)",
    )
    parser.add_argument(
        "--docker-bin",
        default="docker",
        help='Docker CLI command, e.g. "docker" or "sudo -n docker" (default: docker)',
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Stage temp context, run all pre-build validations, print docker build command(s), and exit without building",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    configure_stdio()
    args = parse_args(argv)
    script_path = pathlib.Path(__file__).resolve()
    deploy_dir = script_path.parents[1]
    repo_root = script_path.parents[3]
    harness_src = repo_root / "resource" / "bio-harness"
    skills_src = repo_root / "skills"

    required_paths = [
        deploy_dir / "Dockerfile.bio15",
        deploy_dir / "Dockerfile.bio17",
        deploy_dir / "bio-software.sh",
        deploy_dir / "entrypoint.bio17.sh",
        deploy_dir / "bio16-overlay",
        harness_src / "bio_tools.py",
        harness_src / "tencent_search_mcp.py",
        harness_src / "harness-config.json",
        harness_src / "plugins",
        harness_src / "cases",
        skills_src,
    ]
    if args.mode == "full":
        required_paths.extend([
            harness_src / "sitecustomize.py",
            harness_src / "pylib",
        ])
    for required in required_paths:
        if not required.exists():
            print(f"ERROR: required build input missing: {required}", file=sys.stderr)
            return 1

    docker_cmd = shlex.split(args.docker_bin)
    base_image = args.base_image or (DEFAULT_BIO15_BASE if args.mode == "bio17" else DEFAULT_PIN_BASE)
    bio_tag_label, bio_tag_note = resolve_bio_tag(args.tag, args.bio_tag)
    if bio_tag_note:
        print(f"== [INFO] {bio_tag_note}")

    staging_root = pathlib.Path(tempfile.mkdtemp(prefix="innoscale_bio_ctx_"))
    try:
        print(f"== staging build context ({args.mode} mode) in {staging_root}")

        # Always stage bio16-overlay, entrypoint.bio17.sh, harness files, and input-only cases
        copy_tree_normalized(deploy_dir / "bio16-overlay", staging_root / "bio16-overlay", skip_dirs={"__pycache__"})
        copy_file_normalized(deploy_dir / "entrypoint.bio17.sh", staging_root / "entrypoint.bio17.sh", force_lf=True)

        harness_dst = staging_root / "harness"
        harness_dst.mkdir(parents=True, exist_ok=True)
        for fname in (
            "bio_tools.py",
            "deepseek_search_mcp.py",
            "tencent_search_mcp.py",
            "AGENTS.md",
            "requirements.txt",
            "variant.json",
            "README.md",
            "stage-case.py",
            "search-note.md",
            "search-note-tencent.md",
            "harness-config.json",
        ):
            src_f = harness_src / fname
            if not src_f.is_file():
                raise RuntimeError(f"missing harness file: {src_f}")
            copy_file_normalized(src_f, harness_dst / fname, force_lf=True)

        copy_tree_normalized(
            harness_src / "plugins",
            harness_dst / "plugins",
            skip_dirs={"node_modules", "__pycache__"},
        )
        copy_tree_normalized(
            harness_src / "tests",
            harness_dst / "tests",
            skip_dirs={"__pycache__"},
        )

        case_count = stage_cases_input_only(harness_src / "cases", staging_root / "cases")
        print(f"   staged {case_count} bio-cases (input/ only)")

        if args.mode == "full":
            copy_file_normalized(deploy_dir / "bio-software.sh", staging_root / "bio-software.sh", force_lf=True)
            copy_file_normalized(deploy_dir / "entrypoint.bio17.sh", staging_root / "entrypoint.sh", force_lf=True)
            copy_file_normalized(
                harness_src / "harness-config.json",
                staging_root / "harness-config.json",
                force_lf=True,
            )
            copy_file_normalized(
                harness_src / "sitecustomize.py",
                staging_root / "bio-python" / "sitecustomize.py",
                force_lf=True,
            )
            for py_f in sorted((harness_src / "pylib").glob("*.py")):
                copy_file_normalized(py_f, staging_root / "bio-python" / "site" / py_f.name, force_lf=True)
            skills_files = copy_tree_normalized(skills_src, staging_root / "skills", skip_dirs={"__pycache__"})
            print(f"   staged full-mode extras (bio-python + {skills_files} skill files)")

        validate_staging(staging_root, deploy_dir, args.mode, docker_cmd, base_image)

        build_commands: list[list[str]] = []
        if args.mode == "full":
            build_commands.append([
                *docker_cmd,
                "build",
                "-f",
                str(deploy_dir / "Dockerfile.bio15"),
                "--build-arg",
                f"BASE_IMAGE={base_image}",
                "--build-arg",
                f"PIP_INDEX_URL={args.pip_index_url}",
                "--build-arg",
                f"WITH_BIO_SOFTWARE={args.with_bio_software}",
                "--build-arg",
                "BIO_TAG=v2.4.3-bio15",
                "-t",
                LOCAL_BIO15_INTERMEDIATE_TAG,
                str(staging_root),
            ])
            bio17_base = LOCAL_BIO15_INTERMEDIATE_TAG
        else:
            bio17_base = base_image

        build_commands.append([
            *docker_cmd,
            "build",
            "-f",
            str(deploy_dir / "Dockerfile.bio17"),
            "--build-arg",
            f"BASE_IMAGE={bio17_base}",
            "--build-arg",
            f"BIO_TAG={bio_tag_label}",
            "--build-arg",
            f"PIP_INDEX_URL={args.pip_index_url}",
            "--build-arg",
            f"TORCH_WHEELS={args.torch_wheels}",
            "-t",
            args.tag,
            str(staging_root),
        ])

        if args.dry_run:
            print("\n== dry-run complete (no docker build executed)")
            for idx, cmd in enumerate(build_commands, start=1):
                print(f"   step {idx}: DOCKER_BUILDKIT=1 {format_cmd(cmd)}")
            return 0

        build_env = os.environ.copy()
        build_env["DOCKER_BUILDKIT"] = "1"
        for idx, cmd in enumerate(build_commands, start=1):
            print(f"\n== running build step {idx}/{len(build_commands)}")
            print(f"   DOCKER_BUILDKIT=1 {format_cmd(cmd)}")
            subprocess.run(cmd, env=build_env, check=True)

        inspect_built_image(docker_cmd, args.tag)
        print(f"\nnext: python3 deploy/opencode-bio/scripts/verify-image.py {args.tag} --expected-tag {bio_tag_label}")
        return 0
    finally:
        rmtree_force(staging_root)


if __name__ == "__main__":
    sys.exit(main())
