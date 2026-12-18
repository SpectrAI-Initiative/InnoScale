#!/usr/bin/env python3
"""Publish the tested email image inputs to the existing Daily host via Tencent TAT."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import runpy
import secrets
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parent
HOST = '/opt/innoscale-keycloak'
remote = runpy.run_path(str(ROOT / 'daily-sync.py'))['run']


def execute(cmd):
    output = remote('set -eu\numask 077\ncd ' + HOST + '\n' + cmd + '\necho P2_DONE', timeout=160)
    if not output.rstrip().endswith('P2_DONE'):
        raise SystemExit('Daily command failed: ' + output[-800:])
    if output.strip() != 'P2_DONE':
        print(output.rstrip().removesuffix('P2_DONE').strip(), flush=True)


def package(image, folder):
    label = json.loads(subprocess.check_output(['docker','image','inspect',image]))[0]
    sha = runpy.run_path(str(ROOT/'image/source-state.py'))['fingerprint'](ROOT)['sha256']
    if label['Config']['Labels'].get('org.innoscale.identity.source-sha256') != sha:
        raise SystemExit('Image and local source do not match')
    for file in ('image/Dockerfile','oneid-auth/providers.lock.json','email-ui/configure.py',
                 'providers/registration-resume/configure.py','realm/bootstrap-flows.py','daily-host.py'):
        dest = folder/file
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(ROOT/file, dest)
    folder = folder/"payload"
    folder.mkdir()
    cid = subprocess.check_output(['docker','create',label['Id']], text=True).strip()
    try:
        for name in ('themes','providers'):
            subprocess.run(['docker','cp',cid+':/opt/keycloak/'+name+'/.',str(folder/name)], check=True)
    finally:
        subprocess.run(['docker','rm',cid],check=True,stdout=subprocess.DEVNULL)
    # Download locked public artifacts on the host. Only transfer the custom JARs.
    for dep in json.loads((folder.parent/'oneid-auth/providers.lock.json').read_text())['providers']:
        jar = folder/'providers'/dep['url'].split('/')[-1]
        if hashlib.sha256(jar.read_bytes()).hexdigest() != dep['sha256']:
            raise ValueError('Unexpected JAR: '+jar.name)
        jar.unlink()
    (folder.parent/'source.sha').write_text(sha)
    return sha


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--image', help='Local P2 image tested with the email profile')
    p.add_argument('--credentials-dir', type=Path, default=ROOT.parents[1])
    mode = p.add_mutually_exclusive_group()
    mode.add_argument('--apply',action='store_true')
    mode.add_argument('--rollback',metavar='RELEASE')
    args = p.parse_args()
    remote.__globals__['ROOT'] = args.credentials_dir.resolve()
    if args.rollback:
        import re
        if not re.fullmatch('[0-9a-f]{16}',args.rollback):
            p.error('Invalid release')
        execute('flock -n .daily-theme-deploy.lock python3 -B releases/'+args.rollback+'/daily-host.py rollback')
        return
    if not args.image:
        p.error('--image required')
    release = secrets.token_hex(8)
    path = 'releases/'+release
    with tempfile.TemporaryDirectory() as tmp:
        folder = Path(tmp)/'bundle'
        folder.mkdir()
        sha = package(args.image,folder)
        archive = Path(tmp)/'bundle.tar.gz'
        with tarfile.open(archive,'w:gz') as tar:
            tar.add(folder, arcname='.')
        data = archive.read_bytes()
    digest = hashlib.sha256(data).hexdigest()
    print('Daily release',release,'source',sha,'bytes',len(data),flush=True)
    execute('mkdir -p releases && mkdir '+path)
    encoded = base64.b64encode(data).decode()
    for i in range(0,len(encoded),24000):
        execute(f"printf %s '{encoded[i:i+24000]}' >> {path}/package.b64")
    action = 'apply' if args.apply else 'plan'
    execute(f"""base64 -d {path}/package.b64 > {path}/package.tgz
echo '{digest}  {path}/package.tgz' | sha256sum -c -
tar -xzf {path}/package.tgz -C {path}
flock -n .daily-theme-deploy.lock python3 -B {path}/daily-host.py {action}""")


if __name__ == '__main__':
    main()
