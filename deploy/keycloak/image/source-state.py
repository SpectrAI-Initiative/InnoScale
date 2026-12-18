#!/usr/bin/env python3
"""Fingerprint identity deployment inputs; never include runtime secrets/artifacts."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess

TREES = ('themes', 'providers/identity-gate', 'providers/registration-resume', 'email-ui', 'realm')
FILES = ('image/Dockerfile', 'image/build.sh', 'image/source-state.py',
         'oneid-auth/fetch-providers.sh', 'oneid-auth/providers.lock.json')
SKIP = {'__pycache__', 'node_modules', 'runtime', 'providers.jar'}


def fingerprint(root):
    root = Path(root)
    paths = set()
    for name in TREES:
        folder = root / name
        if folder.exists():
            paths.update(p for p in folder.rglob('*') if p.is_file())
    paths.update(root / name for name in FILES if (root / name).is_file())
    digest = hashlib.sha256()
    count = 0
    for path in sorted(paths):
        relative = path.relative_to(root)
        if any(part.startswith('.') or part in SKIP for part in relative.parts):
            continue
        if relative.parts[0] != 'themes' and path.suffix not in ('.java', '.py', '.sh', '.yaml', '.yml', '.md', '.example') and relative.as_posix() not in FILES:
            continue
        if path.suffix in ('.jar', '.class', '.pyc', '.log'):
            continue
        if path.suffix == '.env' or path.name.startswith('env.') and not path.name.endswith('.example'):
            continue
        digest.update(relative.as_posix().encode() + b'\0' + hashlib.sha256(path.read_bytes()).digest())
        count += 1
    return {'sha256': digest.hexdigest(), 'files': count}


def source_state(root):
    root = Path(root).resolve()
    result = fingerprint(root)
    command = subprocess.run(['git', '-C', str(root), 'status', '--porcelain', '--', '.'],
                             text=True, capture_output=True)
    if command.returncode:
        raise RuntimeError('Cannot establish Git state for the identity source')
    result['dirty'] = bool(command.stdout.strip())
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--plain', action='store_true')
    args = parser.parse_args()
    result = source_state(Path(__file__).resolve().parents[1])
    print(result['sha256'] + ' ' + str(result['dirty']).lower() if args.plain else json.dumps(result))


if __name__ == '__main__':
    main()
