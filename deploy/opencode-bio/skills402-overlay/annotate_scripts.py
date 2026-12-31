#!/usr/bin/env python3
"""Mark the bundled scripts that cannot run in this image.

A sandbox has no route to PyPI -- squid's allowlist carries 51 literature and
bioinformatics domains and pypi.org is deliberately not one of them -- so a
script importing a package the image does not carry can never be made to work
from inside a session. The model cannot tell that from the SKILL.md, which
simply says to run the script, and without the notice below it will run it,
read a traceback, and usually give up on the whole skill.

The bio16 overlay faces the same problem with SCP Hub servers that are down,
and solves it two ways: a notice on the skill, and `prune()` deleting the skill
outright. Deleting is right there because such a skill is only a thin wrapper
around the server -- remove the server and nothing is left. It is wrong here.
Every skill this script touches carries a references/ directory and a median
1478 words of domain guidance, and 21 of them still have working scripts; the
dependency gap costs them one tool, not their substance. So this annotates and
never deletes.

Run after the image's packages are installed, so that what counts as missing is
measured against what the image actually carries, not against a hand-kept list:

    python3 annotate_scripts.py /opt/innoscale/skills [--json report.json]
"""
from __future__ import annotations

import argparse
import ast
import importlib.util
import json
import pathlib
import re
import sys

MARKER = "<!-- innoscale: script-deps-unavailable -->"
STDLIB = set(sys.stdlib_module_names)


def imported_modules(path: pathlib.Path) -> set[str]:
    """Top-level module names a file imports, ignoring relative imports."""
    try:
        tree = ast.parse(path.read_text(encoding="utf-8", errors="replace"))
    except SyntaxError:
        return set()
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module.split(".")[0])
    return names


def unimportable(modules: set[str], siblings: set[str]) -> set[str]:
    """The subset that is neither stdlib, nor a sibling script, nor installed."""
    missing = set()
    for name in modules - STDLIB - siblings:
        try:
            if importlib.util.find_spec(name) is None:
                missing.add(name)
        except Exception:
            # find_spec raises for a parent that is itself absent, and for
            # anything my own regexes mistook for a module name.
            missing.add(name)
    return missing


def notice_for(blocked: dict[str, list[str]], total: int, has_refs: bool) -> str:
    lines = [
        MARKER,
        "",
        "> **这些脚本在当前沙箱里跑不了**",
        ">",
        "> 沙箱没有 PyPI 出口，下列脚本缺少的依赖装不上。不要尝试 "
        "`pip install`，也不要因为报错就放弃这个技能：",
        ">",
    ]
    for script in sorted(blocked):
        packages = "、".join(sorted(blocked[script]))
        lines.append(f"> - `{script}` — 缺 {packages}")
    runnable = total - len(blocked)
    fallback = (
        "改用 `references/` 下的资料自行完成" if has_refs
        else "依据本技能正文的方法自行完成"
    )
    lines.append(">")
    if runnable > 0:
        lines.append(
            f"> 本技能另外 {runnable} 个脚本依赖齐全，可以照常运行；"
            f"上面这些脚本负责的部分，请{fallback}。"
        )
    else:
        lines.append(
            f"> 本技能的脚本都在上面，没有可运行的。请{fallback}分析，"
            "那部分不依赖这些包。"
        )
    lines.append("")
    return "\n".join(lines)


def insert_after_frontmatter(text: str, block: str) -> str:
    """Put the block just below the YAML frontmatter, or at the very top."""
    match = re.match(r"^---\r?\n.*?^---\r?\n", text, flags=re.S | re.M)
    if match:
        return text[: match.end()] + "\n" + block + text[match.end():]
    return block + "\n" + text


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=pathlib.Path)
    parser.add_argument("--json", type=pathlib.Path, default=None)
    args = parser.parse_args()

    report: dict[str, dict] = {}
    for skill_md in sorted(args.root.glob("*/SKILL.md")):
        skill = skill_md.parent
        scripts = sorted(skill.rglob("*.py"))
        if not scripts:
            continue
        siblings = {s.stem for s in scripts}
        blocked = {}
        for script in scripts:
            missing = unimportable(imported_modules(script), siblings)
            if missing:
                blocked[str(script.relative_to(skill))] = sorted(missing)
        if not blocked:
            continue

        text = skill_md.read_text(encoding="utf-8", errors="replace")
        if MARKER not in text:
            skill_md.write_text(
                insert_after_frontmatter(
                    text,
                    notice_for(blocked, len(scripts), (skill / "references").is_dir()),
                ),
                encoding="utf-8",
            )
        report[skill.name] = {
            "blocked": blocked,
            "scripts": len(scripts),
            "runnable": len(scripts) - len(blocked),
        }

    annotated = len(report)
    dead = sum(len(r["blocked"]) for r in report.values())
    packages = sorted({p for r in report.values() for ps in r["blocked"].values() for p in ps})
    print(f"annotated {annotated} skills, {dead} unrunnable scripts, {len(packages)} missing packages")
    if args.json:
        args.json.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
