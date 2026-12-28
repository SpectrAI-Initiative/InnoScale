#!/usr/bin/env python3
"""Pack a pre/online deploy tree from git HEAD + working-tree overlays.

Uses `git archive` (avoids Windows tar bracket-glob bugs and slow full-tree walks).
Overlays current copies of paths that commonly change for CCR/base/deploy docs.
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path

OVERLAY_PATHS = [
    "docker-compose.yml",
    "Dockerfile.base",
    "AGENTS.md",
    "docs/ops/开发说明.md",
    "docs/architecture/用户与数据隔离.md",
    "apps/api/Dockerfile",
    "apps/web/Dockerfile",
    "apps/api/README.md",
    "scripts/docker-build-base.ps1",
    "scripts/docker-build-base.sh",
    "scripts/docker-ensure-base.ps1",
    "scripts/docker-ensure-base.sh",
    "scripts/docker-ccr-login.ps1",
    "scripts/docker-ccr-login.sh",
    "scripts/docker-up-local.ps1",
    "scripts/docker-up-local.sh",
    "scripts/docker-up-pre.sh",
    "scripts/docker-up-online.sh",
    "scripts/pack-deploy-tree.py",
]

REMOVE_LEGACY = [
    "scripts/pack-online-tree.py",
    "scripts/docker-build-deps.ps1",
    "scripts/docker-build-deps.sh",
    "Dockerfile.deps",
]


def run(cmd: list[str], cwd: Path) -> None:
    subprocess.run(cmd, cwd=str(cwd), check=True)


def pack(root: Path, output: Path) -> None:
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="innoscale-pack-") as tmp:
        stage = Path(tmp) / "tree"
        stage.mkdir()
        archive = Path(tmp) / "head.tar.gz"
        run(["git", "archive", "--format=tar.gz", "-o", str(archive), "HEAD"], root)
        run(["tar", "-xzf", str(archive), "-C", str(stage)], root)

        for rel in OVERLAY_PATHS:
            src = root / rel
            if not src.is_file():
                continue
            dest = stage / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dest)

        for rel in REMOVE_LEGACY:
            p = stage / rel
            if p.exists():
                p.unlink()

        required = [
            "apps/api/Dockerfile",
            "apps/web/Dockerfile",
            "Dockerfile.base",
            "docker-compose.yml",
            "scripts/docker-ensure-base.sh",
            "scripts/docker-ccr-login.sh",
            "scripts/docker-up-pre.sh",
        ]
        missing = [r for r in required if not (stage / r).is_file()]
        if missing:
            raise SystemExit(f"pack-deploy-tree: missing {missing}")

        if output.exists():
            output.unlink()
        with tarfile.open(output, "w:gz") as tar:
            for path in stage.rglob("*"):
                if path.is_file():
                    tar.add(path, arcname=path.relative_to(stage).as_posix())

    size = output.stat().st_size
    print(f"PACK_OK file={output} bytes={size}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    pack(args.root.resolve(), args.output.resolve())


if __name__ == "__main__":
    main()
