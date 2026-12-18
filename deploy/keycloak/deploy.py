#!/usr/bin/env python3
"""Deploy a packaged P2 stack on its host. Never target a shared database."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import urllib.request
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
sys.dont_write_bytecode = True


def module(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / 'image' / (name + '.py'))
    obj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obj)
    return obj


def validate(target, env):
    for key in ('KC_IMAGE','KC_ADMIN_PASSWORD','KC_DB_PASSWORD','KC_DB_ROOT_PASSWORD',
                'OIDC_DAILY_SECRET','OIDC_PROD_SECRET','KC_HOSTNAME','KC_SMTP_HOST',
                'KC_SMTP_USER','KC_SMTP_PASSWORD','KC_SMTP_FROM'):
        if not env.get(key):
            raise SystemExit('Missing ' + key)
    if env.get('KC_DB_URL') != 'jdbc:mysql://mysql:3306/keycloak' or env.get('KC_DB_USERNAME') != 'keycloak':
        raise SystemExit('Only a dedicated Compose MySQL is supported')
    host = urlsplit(env['KC_HOSTNAME'])
    if target == 'workstation':
        if env['KC_HOSTNAME'] != 'http://127.0.0.1:3000/auth' or env['KC_SMTP_FROM'] != 'daily-accounts@mail.innoscale.cn':
            raise SystemExit('Expected local gateway and daily SMTP')
    elif target == 'local':
        if host.hostname != '127.0.0.1' or host.port != 39280 or env.get('SMS_SERVICE') != 'dummy':
            raise SystemExit('Local acceptance requires 127.0.0.1:39280 and dummy SMS')
    else:
        if env.get('IDENTITY_TARGET') != target or host.scheme != 'https' or not host.hostname:
            raise SystemExit('Target mismatch or missing HTTPS hostname')
        if (host.hostname == 'innoscale.cn') != (target == 'prod') or host.hostname in ('localhost','127.0.0.1'):
            raise SystemExit('Invalid hostname for this target')
        if target != 'prod' and env['KC_SMTP_FROM'] != 'daily-accounts@mail.innoscale.cn':
            raise SystemExit('Use daily SMTP for non-production tests')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('target', choices=['local','workstation','daily','pre','prod'])
    parser.add_argument('--env-file', required=True, type=Path)
    parser.add_argument('--report-dir', required=True, type=Path)
    parser.add_argument('--profile', choices=['email', 'phone'], default='email')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    os.umask(0o077)
    env = module('check-readiness').read_env(args.env_file)
    validate(args.target, env)
    clean = {k:os.environ[k] for k in ('PATH','HOME','DOCKER_CONFIG','TMPDIR') if k in os.environ}
    clean['DOCKER_HOST'] = 'unix://' + str(Path('/var/run/docker.sock'))
    if not Path('/var/run/docker.sock').exists():
        clean['DOCKER_HOST'] = 'unix://' + str(Path.home()/'.docker/run/docker.sock')
    def run(*cmd, **kwargs):
        return subprocess.run(cmd, env=clean, check=True, **kwargs)
    image = json.loads(run('docker','image','inspect',env['KC_IMAGE'],capture_output=True).stdout)[0]
    labels = image['Config']['Labels'] or {}
    if labels.get('org.innoscale.identity.source-sha256') != module('source-state').fingerprint(ROOT)['sha256']:
        raise SystemExit('Image and checkout differ')
    project = {'local':'innoscale-identity-check-39280','workstation':'innoscale-identity'}.get(args.target, 'innoscale-p2-' + args.target)
    if args.profile == 'phone' and args.target != 'local':
        raise SystemExit('Phone profile is limited to the isolated test stack')
    if env.get('SMS_SERVICE','dummy') != 'dummy':
        raise SystemExit('SMS must remain disabled')
    print(args.target, image['Id'], 'apply' if args.apply else 'plan', flush=True)
    if not args.apply:
        return
    report = args.report_dir.resolve()
    report.mkdir(mode=0o700, parents=True, exist_ok=True)
    if args.profile == 'phone':
        run(sys.executable,'-B',ROOT/'image/check-local.py','--env-file',args.env_file.resolve(),'--report-dir',report)
        return
    if args.target not in ('local','workstation') and labels.get('org.innoscale.identity.source-dirty') != 'false':
        raise SystemExit('Cloud deployment requires a clean build')
    compose = ['docker','compose','--project-name',project,'--env-file',args.env_file.resolve()]
    for file in ('compose.dev.yml','compose.local-db.yml','compose.image.yml','compose.email.yml'):
        compose.extend(['-f', ROOT/file])
    port = 8280
    if args.target == 'local':
        port = 39280
        overlay = report/'port.yml'
        overlay.write_text('services:\n  keycloak:\n    ports: !override ["127.0.0.1:39280:8080"]\n')
        compose.extend(['-f', overlay])
    with (report/'deploy.log').open('w') as log:
        def step(*cmd):
            run(*cmd,stdout=log,stderr=subprocess.STDOUT)
        step(*compose,'up','-d','mysql','keycloak')
        base = f'http://127.0.0.1:{port}'
        for _ in range(90):
            try:
                with urllib.request.urlopen(base+'/realms/master/.well-known/openid-configuration',timeout=3):
                    break
            except OSError:
                time.sleep(2)
        else:
            raise SystemExit('Keycloak did not become ready')
        step(*compose,'run','--rm','--no-deps','realm-apply')
        clean['KC_ADMIN_PASSWORD'] = env['KC_ADMIN_PASSWORD']
        step(sys.executable,'-B',ROOT/'email-ui/configure.py','--base',base,'--user',env.get('KC_ADMIN_USER','admin'))
    api = module('../email-ui/configure').Admin(base,'innoscale',env.get('KC_ADMIN_USER','admin'),env['KC_ADMIN_PASSWORD'])
    path = '/admin/realms/innoscale'
    realm = api.call(path)
    expected = dict(loginTheme='innoscale-email',browserFlow='innoscale-email-browser-v3',
                    registrationFlow='innoscale-email-registration',verifyEmail=True,registrationEmailAsUsername=True)
    if any(realm.get(key) != value for key,value in expected.items()):
        raise RuntimeError('Email realm settings differ')
    if any(i['enabled'] for i in api.call(path+'/identity-provider/instances') if i['alias']=='weixin'):
        raise RuntimeError('WeChat still enabled')
    actions = api.call(path+'/authentication/required-actions')
    if any(i['enabled'] for i in actions if i['alias']=='UPDATE_PHONE_NUMBER'):
        raise RuntimeError('Phone binding still enabled')
    (report/'email-result.json').write_text(json.dumps(dict(expected,image=image['Id'],project=project),indent=2))
    print('Verified email login and registration configuration, WeChat and phone binding disabled.')


if __name__ == '__main__':
    main()
