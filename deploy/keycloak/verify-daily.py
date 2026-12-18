#!/usr/bin/env python3
"""Inspect the current Daily release. Never apply configuration or redeploy."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess

ROOT = Path(__file__).resolve().parent

# The current release was built on the Daily host. Compare inputs, not ARM and x86 image IDs.
REMOTE = r"""
import hashlib, json, re, subprocess, urllib.parse, urllib.request
from pathlib import Path

def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)

name = 'innoscale-keycloak-identity-keycloak-1'
container = json.loads(subprocess.check_output(['docker','inspect',name]))[0]
config = container['Config']
release = re.fullmatch(r'innoscale-keycloak:daily-([a-f0-9]{16})', config['Image'])
require(release and container['State']['Running'], 'No active P2 Daily image')
folder = Path('/opt/innoscale-keycloak/releases') / release[1]
sha = (folder/'source.sha').read_text().strip()
require(sha == config['Labels']['org.innoscale.identity.source-sha256'], 'Release label mismatch')
require(not container['Mounts'], 'Unexpected mounted files')
require("--optimized" in config["Cmd"], "Unexpected Keycloak startup mode")
before = folder/'before'
with (before/'keycloak.sql').open('rb') as stream:
    digest = hashlib.file_digest(stream, 'sha256').hexdigest()
require(digest == (before/'keycloak.sha256').read_text().split()[0], 'Backup checksum failed')
baseline = json.loads((before/'state.json').read_text())
env = dict(x.split('=',1) for x in config['Env'])
db = urllib.parse.urlparse(env['KC_DB_URL'].removeprefix('jdbc:'))
require(db.hostname == '172.17.16.16' and db.path == '/keycloak' and (db.port or 3306) == 3306, 'Wrong database')
base = 'http://127.0.0.1:8280'
body = urllib.parse.urlencode(dict(client_id='admin-cli',grant_type='password',
    username=env['KC_BOOTSTRAP_ADMIN_USERNAME'],password=env['KC_BOOTSTRAP_ADMIN_PASSWORD'])).encode()
with urllib.request.urlopen(base+'/realms/master/protocol/openid-connect/token',body,timeout=10) as response:
    token = json.load(response)['access_token']

def get(suffix):
    req = urllib.request.Request(base+'/admin/realms/innoscale'+suffix,headers={'Authorization':'Bearer '+token})
    with urllib.request.urlopen(req, timeout=10) as response:
        return json.load(response)

realm = get('')
expected = dict(loginTheme='innoscale-email', browserFlow='innoscale-email-browser-v3',
    registrationFlow='innoscale-email-registration', verifyEmail=True, registrationEmailAsUsername=True)
require(all(realm.get(k)==v for k,v in expected.items()),'Unexpected email profile')
require(realm['smtpServer'].get('from')=='daily-accounts@mail.innoscale.cn','Unexpected SMTP sender')
require(not any(x['enabled'] and x['alias']=='weixin' for x in get('/identity-provider/instances')), 'WeChat enabled')
require(not any(x['enabled'] and x['alias']=='UPDATE_PHONE_NUMBER' for x in get('/authentication/required-actions')), 'Phone binding enabled')
print(json.dumps(dict(release=release[1],image=container['Image'],source=sha,backup='checksum OK',
    mounts=0,usersNow=get('/users/count'),credentialRowsBefore=baseline['CREDENTIAL'][0],**expected)))
"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--credentials-dir',type=Path,default=ROOT.parents[1])
    parser.add_argument('--local-only',action='store_true',help='No cloud access')
    parser.add_argument('--require-clean',action='store_true',help='Fail on uncommitted identity files')
    args = parser.parse_args()
    state = runpy.run_path(str(ROOT/'image/source-state.py'))['source_state'](ROOT)
    print('Local Keycloak inputs:',json.dumps(state),flush=True)
    subprocess.run(['git','-C',ROOT,'status','--short','--','.'],check=True)
    if not args.local_only:
        run = runpy.run_path(str(ROOT/'daily-sync.py'))['run']
        run.__globals__['ROOT'] = args.credentials_dir.resolve()
        output = run("python3 -B - <<'PYREMOTE'\n"+REMOTE+"\nPYREMOTE")
        try:
            data = json.loads(output)
        except ValueError:
            raise SystemExit('Daily verification failed. Check TAT, host prerequisites and release state.') from None
        print('Daily:',json.dumps(data,indent=2))
        if data['source'] != state['sha256']:
            raise SystemExit('Daily source differs from the current checkout')
        print('PASS: Daily image input fingerprint, email profile and backup checksum')
    if args.require_clean and state['dirty']:
        raise SystemExit('Uncommitted Keycloak changes. Check Git status before handoff.')


if __name__ == '__main__':
    main()
