#!/usr/bin/env python3
"""Daily only. Invoked under flock by deploy-daily.py. Never imports users or replaces the database."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess as sp
import sys
import time
import urllib.parse as url

HERE = Path(__file__).resolve().parent
ROOT = Path('/opt/innoscale-keycloak')
BASE = 'http://127.0.0.1:8280'
REALM = '/admin/realms/innoscale'
NAME = 'innoscale-keycloak-identity-keycloak-1'
OVERRIDE = ROOT/'compose.override.yml'
SNAP = HERE/'before'
COMPOSE = ['docker','compose','-p','innoscale-keycloak-identity']
EMAIL = runpy.run_path(str(HERE/'email-ui/configure.py'))
FIELDS = ('loginTheme','registrationFlow','browserFlow','verifyEmail','registrationAllowed',
          'registrationEmailAsUsername','loginWithEmailAllowed','resetPasswordAllowed')
ACTIONS = ('UPDATE_PASSWORD','VERIFY_EMAIL')


def require(ok, message):
    if not ok:
        raise RuntimeError(message)


def inspect():
    return json.loads(sp.check_output(['docker','inspect',NAME]))[0]


def wait_admin():
    for _ in range(60):
        try:
            return EMAIL['Admin'](BASE, 'innoscale', env['KC_BOOTSTRAP_ADMIN_USERNAME'],
                                  env['KC_BOOTSTRAP_ADMIN_PASSWORD'])
        except OSError as exc:
            if getattr(exc,'code',None) in (401,403):
                raise
            time.sleep(1)
    raise RuntimeError('Keycloak unavailable')


def baseline():
    result = {}
    for table in ('USER_ENTITY','CREDENTIAL','FEDERATED_IDENTITY','USER_REQUIRED_ACTION',
                  'REALM_SMTP_CONFIG','USER_ATTRIBUTE','USER_ROLE_MAPPING'):
        rows = sp.check_output(['mysql',*args,'-BN','keycloak','-e','SELECT * FROM '+table],env=mysql_env)
        lines = sorted(rows.splitlines())
        result[table] = [len(lines),hashlib.sha256(b'\n'.join(lines)).hexdigest()]
    require(result['USER_ENTITY'][0] and result['CREDENTIAL'][0], 'Empty identity database')
    return result


def save(admin):
    SNAP.mkdir(mode=0o700)
    region = admin.call(REALM)
    (SNAP/'realm.json').write_text(json.dumps(region))
    (SNAP/'profile.json').write_text(json.dumps(admin.call(REALM+'/users/profile')))
    actions = admin.call(REALM+'/authentication/required-actions')
    (SNAP/'actions.json').write_text(json.dumps([a for a in actions if a['alias'] in ACTIONS]))
    (SNAP/'compose.yml').write_bytes((ROOT/'compose.yml').read_bytes())
    if OVERRIDE.exists():
        (SNAP/'override').write_bytes(OVERRIDE.read_bytes())
    with (SNAP/'keycloak.sql').open('xb') as dump:
        sp.run(['mysqldump',*args,'--single-transaction','--no-tablespaces','--skip-lock-tables',
                '--set-gtid-purged=OFF','--hex-blob','keycloak'],env=mysql_env,stdout=dump,check=True)
    data = (SNAP/'keycloak.sql').read_bytes()
    require(all(b'INSERT INTO `'+t+b'`' in data for t in (b'USER_ENTITY',b'CREDENTIAL',b'REALM'))
            and b'Dump completed' in data[-512:], 'Incomplete SQL backup')
    (SNAP/'keycloak.sha256').write_text(hashlib.sha256(data).hexdigest()+'  keycloak.sql\n')
    (SNAP/'state.json').write_text(json.dumps(baseline()))


def prepare():
    ctx = HERE/'payload'
    for dep in json.loads((HERE/'oneid-auth/providers.lock.json').read_text())['providers']:
        uri = dep['url']
        require(uri.startswith('https://repo.maven.apache.org/maven2/'), 'Provider origin')
        target = ctx/'providers'/uri.split('/')[-1]
        sp.run(['curl','-fsS','--retry','2','--max-time','25',uri,'-o',target],check=True)
        require(hashlib.sha256(target.read_bytes()).hexdigest()==dep['sha256'],'Provider digest mismatch')
    for f in ctx.rglob('*'):
        f.chmod(0o755 if f.is_dir() else 0o644)
    with (HERE/'build.log').open('w') as log:
        sp.run(['docker','build','--network=none','--label','org.innoscale.identity.source-sha256='+sha,
                '-t',image,'-f',HERE/'image/Dockerfile',ctx],check=True,stdout=log,stderr=sp.STDOUT)


def restart():
    with (HERE/'restart.log').open('a') as log:
        sp.run([*COMPOSE,'up','-d','--no-deps','--no-build','keycloak'],check=True,stdout=log,stderr=sp.STDOUT)
    return wait_admin()


def rollback():
    require((SNAP/'compose.yml').read_bytes()==(ROOT/'compose.yml').read_bytes(),'Compose drift')
    if (SNAP/'override').exists():
        OVERRIDE.write_bytes((SNAP/'override').read_bytes())
    else:
        OVERRIDE.unlink(missing_ok=True)
    admin = restart()
    previous = json.loads((SNAP/'realm.json').read_text())
    admin.call(REALM,{k:previous.get(k) for k in FIELDS},'PUT')
    admin.call(REALM+'/users/profile',json.loads((SNAP/'profile.json').read_text()),'PUT')
    for action in json.loads((SNAP/'actions.json').read_text()):
        admin.call(REALM+'/authentication/required-actions/'+action['alias'],action,'PUT')
    require(admin.call(REALM)['browserFlow']==previous['browserFlow'],'Rollback failed')
    print('Restored previous image and realm settings')


def main(mode):
    require(Path.cwd()==ROOT and HERE.parent==ROOT/'releases','Daily host only')
    require(db.hostname=='172.17.16.16' and db.path=='/keycloak' and (db.port or 3306)==3306,
            'Unexpected Daily identity database')
    require(env['KC_HOSTNAME']=='http://127.0.0.1:3000/auth','Wrong hostname')
    if mode=='rollback':
        require(inspect()['Config']['Image']==image,'Only the active release can be rolled back')
        rollback()
        return
    require(not OVERRIDE.exists() or OVERRIDE.read_text().startswith('# P2 Daily\n'),'Unmanaged override')
    cfg=json.loads(sp.check_output([*COMPOSE,'config','--format','json']))['services']['keycloak']
    require(all(cfg['environment'].get(k)==env[k] for k in env if k.startswith(('KC_DB','KC_HOSTNAME','KC_BOOTSTRAP_ADMIN'))),'Database or admin configuration drift')
    admin=wait_admin()
    r=admin.call(REALM)
    require(r['smtpServer'].get('from')=='daily-accounts@mail.innoscale.cn','Unexpected sender')
    clients=admin.call(REALM+'/clients?clientId=innoscale-daily')
    require(len(clients)==1 and 'http://127.0.0.1:3000/api/auth/oidc/callback' in clients[0]['redirectUris'],'Missing Daily client')
    require(not any(x['enabled'] and x['alias']=='weixin' for x in admin.call(REALM+'/identity-provider/instances')),'WeChat enabled')
    print('Daily users:',admin.call(REALM+'/users/count'),'flow:',r['browserFlow'])
    if mode=='plan':
        return
    require(mode=='apply','Unknown mode')
    prepare()
    save(wait_admin())
    overlay = """# P2 Daily
services:
  keycloak:
    image: %s
    volumes: !reset []
    command: [start, --optimized, --http-enabled=true, --hostname-strict=false, --http-port=8280, --spi-phone-default-service=dummy, --spi-phone-default-duplicate-phone=false, --spi-phone-default-canonicalize-phone-numbers=E164, --spi-phone-default-phone-default-region=CN]
""" % image
    try:
        OVERRIDE.write_text(overlay)
        admin=restart()
        current=inspect()
        require(current['Config']['Image']==image and not current['Mounts'],'Unexpected container')
        EMAIL['configure'](admin,'innoscale')
        r=admin.call(REALM)
        require(r['loginTheme']=='innoscale-email' and r['browserFlow']=='innoscale-email-browser-v3'
                and r['registrationFlow']=='innoscale-email-registration' and r['verifyEmail'],'Realm verification failed')
        require(admin.call(REALM+'/clients?clientId=innoscale-daily')==clients,'Client changed')
        before=json.loads((SNAP/'state.json').read_text())
        after=baseline()
        different=[k for k in before if before[k]!=after[k]]
        require(not different,'Data drift: '+str(different))
        print('Verified',image,current['Image'], 'unchanged:',list(before))
    except Exception:
        rollback()
        raise


if __name__=='__main__':
    os.umask(0o077)
    env=dict(x.split('=',1) for x in inspect()['Config']['Env'])
    db=url.urlparse(env['KC_DB_URL'].removeprefix('jdbc:'))
    args=['-h',db.hostname,'-P',str(db.port or 3306),'-u',env['KC_DB_USERNAME']]
    mysql_env=dict(os.environ,MYSQL_PWD=env['KC_DB_PASSWORD'])
    image='innoscale-keycloak:daily-'+HERE.name
    sha=(HERE/'source.sha').read_text().strip()
    main(sys.argv[1])
