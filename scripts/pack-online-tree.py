#!/usr/bin/env python3
"""Pack a deploy tree for online CVM without shell-globbing Next.js [param] dirs.

Windows tar/bsdtar may treat `[workspaceId]` as a character class and silently
drop `src/app/workspace/[workspaceId]/page.tsx`, which ships a hard Next 404
for `/workspace/:id` after docker-up-online.
"""
from __future__ import annotations

import argparse
import tarfile
from pathlib import Path


EXCLUDE_NAMES = {
    ".git",
    "node_modules",
    ".next",
    "reference",
    ".worktrees",
    ".superpowers",
    ".venv-docs",
    ".runtime",
    "batch-test-logs",
    "test-results",
    "tmp-playwright-review",
    ".tmp-ws404",
    ".tmp-deploy",
    ".cursor",
    ".env.docker.local",
    ".env.docker.online",
}


def should_skip(root: Path, path: Path) -> bool:
    rel = path.relative_to(root).as_posix()
    parts = rel.split("/")
    if parts and parts[0] == "workspace":
        # Host research mount only; keep src/app/workspace page routes.
        return True
    if any(part in EXCLUDE_NAMES for part in parts):
        return True
    if rel.startswith("tmp-"):
        return True
    if path.suffix == ".pem":
        return True
    return False


def pack(root: Path, output: Path) -> list[str]:
    output.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(output, "w:gz") as tar:
        for path in root.rglob("*"):
            if path.is_file() and not should_skip(root, path):
                tar.add(path, arcname=path.relative_to(root).as_posix())
    with tarfile.open(output, "r:gz") as tar:
        names = [name.replace("\\", "/") for name in tar.getnames()]
    workspace_pages = [name for name in names if name.startswith("src/app/workspace/") and name.endswith("page.tsx")]
    if not workspace_pages:
        raise SystemExit("pack-online-tree: missing src/app/workspace/**/page.tsx (bracket path dropped?)")
    return workspace_pages


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    pages = pack(args.root.resolve(), args.output.resolve())
    print(f"PACK_OK file={args.output} workspace_pages={pages}")


if __name__ == "__main__":
    main()
