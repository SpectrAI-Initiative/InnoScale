#!/usr/bin/env python3
"""Verify the packaged identity image against an isolated local MySQL.

No emails/SMS are sent. Never connects to the configured daily/production DB.
Only a project named innoscale-identity-check-<port> is created or updated.
"""
from __future__ import annotations
import argparse
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request


def read_env(path):
    values = {}
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        key, value = line.split('=', 1)
        values[key] = value.strip().strip('"').strip("'")
    return values


def verify_legacy_gate(base, email, password, container, bound=False, register=False, recovery=False):
    import html
    import re
    import http.cookiejar
    class Authorized(Exception):
        pass

    class LocalOnly(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            if newurl.startswith('http://127.0.0.1:3000/api/auth/oidc/callback?') and 'code' in urllib.parse.parse_qs(urllib.parse.urlsplit(newurl).query):
                raise Authorized()
            if not newurl.startswith(base + '/'):
                raise RuntimeError('Unexpected redirect before phone binding')
            return super().redirect_request(req, fp, code, msg, headers, newurl)
    # Match browser secure-cookie handling on trusted loopback only.
    policy = http.cookiejar.DefaultCookiePolicy(secure_protocols=('https', 'http'))
    browser = urllib.request.build_opener(LocalOnly(), urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar(policy)))
    query = urllib.parse.urlencode(dict(client_id='innoscale-daily', scope='openid',
        response_type='code', redirect_uri='http://127.0.0.1:3000/api/auth/oidc/callback',
        code_challenge=secrets.token_urlsafe(32), code_challenge_method='S256'))
    url = base + '/realms/innoscale/protocol/openid-connect/auth?' + query
    if register:
        url = url.replace('/auth?', '/registrations?')
    page = browser.open(url, timeout=10).read().decode()
    if register:
        form = re.search(r'<form[^>]+id="kc-register-form"[^>]+action="([^"]+)"', page)
        if not form:
            raise RuntimeError('Registration form missing')
        action = urllib.parse.urljoin(base, html.unescape(form[1]))
        if not action.startswith(base + '/'):
            raise RuntimeError('Registration action left isolated Keycloak')
        number, code = dummy_code(browser, base, container, 'registration')
        fields = dict(username=number,phoneNumber=number,code=code,email=email,password=password)
        fields['password-confirm'] = password
        try:
            browser.open(action, urllib.parse.urlencode(fields).encode(), timeout=10)
        except Authorized:
            return number
        raise RuntimeError('Registration did not reach callback')
    for field, value in [('username', email), ('password', password)]:
        if recovery and field == 'password':
            link = re.search(r'href="([^"]+/login-actions/reset-credentials[^"]*)"', page)
            if not link:
                raise RuntimeError('Password reset link missing')
            reset = urllib.parse.urljoin(base, html.unescape(link[1]))
            if not reset.startswith(base + '/'):
                raise RuntimeError('Reset left isolated Keycloak')
            reset_page = browser.open(reset, timeout=10).read().decode()
            if 'id="kc-reset-password-form"' not in reset_page or 'name="username"' not in reset_page:
                raise RuntimeError('Reset form missing')
            return
        form = re.search(r'<form[^>]+id="kc-form-login"[^>]+action="([^"]+)"', page)
        if not form or 'name="' + field + '"' not in page:
            raise RuntimeError('Missing login step: ' + field)
        action = urllib.parse.urljoin(base, html.unescape(form[1]))
        if not action.startswith(base + '/'):
            raise RuntimeError('Login action left isolated Keycloak')
        try:
            page = browser.open(action, urllib.parse.urlencode({field:value}).encode(), timeout=10).read().decode()
        except Authorized:
            if bound and field == 'password':
                return
            raise RuntimeError('Unbound user reached application callback') from None
    if bound:
        raise RuntimeError('Bound user failed to reach callback')
    if 'id="kc-phone-form"' not in page or 'id="phoneNumber"' not in page:
        raise RuntimeError('Old email account did not reach phone binding')


    action = html.unescape(re.search(r'<form[^>]+id="kc-phone-form"[^>]+action="([^"]+)"', page)[1])
    if not action.startswith(base + '/'):
        raise RuntimeError('Binding action left isolated Keycloak')
    number, code = dummy_code(browser, base, container, 'verification')
    wrong = ('1' if code[0] != '1' else '2') + code[1:]
    retry = browser.open(action, urllib.parse.urlencode(dict(phoneNumber=number,code=wrong)).encode(),timeout=10).read().decode()
    form = re.search(r'<form[^>]+id="kc-phone-form"[^>]+action="([^"]+)"', retry)
    if not form:
        raise RuntimeError('Invalid code did not return to binding')
    action = urllib.parse.urljoin(base, html.unescape(form[1]))
    if not action.startswith(base + '/'):
        raise RuntimeError('Retry left isolated Keycloak')
    try:
        browser.open(action, urllib.parse.urlencode(dict(phoneNumber=number,code=code)).encode(),timeout=10)
    except Authorized:
        return number
    raise RuntimeError('Phone binding did not complete')


def dummy_code(browser, base, container, kind):
    import re
    # Only the isolated dummy provider may be used, never send an actual SMS.
    for attempt in range(5):
        number = '139' + str(secrets.randbelow(100000000)).zfill(8)
        try:
            with browser.open(base + '/realms/innoscale/sms/' + kind + '-code?phoneNumber=' + number, timeout=10):
                break
        except urllib.error.HTTPError as error:
            if error.code != 503 or attempt == 4:
                raise
    logs = subprocess.run(['docker','logs','--tail','80',container],capture_output=True,text=True,check=True)
    codes = re.findall(r'To: (?:\+86)?' + number + r' >>> .*?(?:registration|verification) code: (\d{4,8})',logs.stdout + logs.stderr)
    if not codes:
        raise RuntimeError('Missing isolated dummy code')
    return number, codes[-1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--env-file', type=Path, required=True)
    parser.add_argument('--report-dir', type=Path, required=True)
    parser.add_argument('--port', type=int, default=39280)
    args = parser.parse_args()
    env = read_env(args.env_file)
    if env.get('SMS_SERVICE') != 'dummy' or os.environ.get('SMS_SERVICE','dummy') != 'dummy':
        parser.error('Only dummy SMS is allowed')
    hostname = urllib.parse.urlparse(env.get('KC_HOSTNAME', ''))
    if hostname.hostname not in ('127.0.0.1', 'localhost') or hostname.port != args.port:
        parser.error('KC_HOSTNAME must point to this loopback test port')
    if env.get('KC_DB_URL') != 'jdbc:mysql://mysql:3306/keycloak':
        parser.error('Only the isolated Compose MySQL endpoint is allowed')
    if not env.get('KC_IMAGE'):
        parser.error('KC_IMAGE must explicitly identify the candidate image')
    report = args.report_dir.resolve()
    report.mkdir(parents=True, exist_ok=True)
    report.chmod(0o700)
    kcroot = Path(__file__).resolve().parents[1]
    project = f'innoscale-identity-check-{args.port}'
    overlay = report / 'port.yml'
    overlay.write_text(f'services:\n  keycloak:\n    ports: !override\n      - "127.0.0.1:{args.port}:8080"\n')
    compose = ['docker', 'compose', '--project-name', project, '--env-file', str(args.env_file.resolve())]
    for file in [kcroot/'compose.dev.yml', kcroot/'compose.local-db.yml', kcroot/'compose.image.yml', kcroot/'compose.phone.yml', overlay]:
        compose += ['-f', str(file)]

    def command(name, argv, command_env=None):
        logfile = report / (name + '.log')
        with logfile.open('w') as output:
            result = subprocess.run(argv, env=command_env, stdout=output, stderr=subprocess.STDOUT)
        logfile.chmod(0o600)
        if result.returncode:
            raise RuntimeError(f'{name} failed (exit {result.returncode}); see {logfile}')

    command('up', compose + ['up', '-d', 'mysql', 'keycloak'])
    base = f'http://127.0.0.1:{args.port}'
    token = None
    for _ in range(90):
        try:
            data = urllib.parse.urlencode({'client_id':'admin-cli', 'grant_type':'password',
                'username':env.get('KC_ADMIN_USER','admin'), 'password':env['KC_ADMIN_PASSWORD']}).encode()
            token = json.load(urllib.request.urlopen(base+'/realms/master/protocol/openid-connect/token', data, timeout=5))['access_token']
            break
        except (urllib.error.URLError, http.client.HTTPException, OSError, KeyError):
            time.sleep(1)
    if not token:
        raise RuntimeError('Isolated Keycloak did not become ready')

    def admin(path='', body=None, method=None):
        request = urllib.request.Request(base+'/admin/realms/innoscale'+path,
            data=None if body is None else json.dumps(body).encode(), method=method,
            headers={'Authorization':'Bearer '+token, 'Content-Type':'application/json'})
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read()
            return json.loads(data) if data else None

    def apply(round_number):
        command(f'apply-{round_number}', compose + ['run', '--rm', '--no-deps', 'realm-apply'])
        process_env = os.environ.copy()
        process_env['KC_ADMIN_PASSWORD'] = env['KC_ADMIN_PASSWORD']
        command(f'flows-{round_number}', ['python3', str(kcroot/'realm/bootstrap-flows.py'),
            '--base',base,'--user',env.get('KC_ADMIN_USER','admin')], process_env)

    def snapshot():
        realm = admin()
        keys = ['loginTheme','browserFlow','registrationFlow','verifyEmail','registrationEmailAsUsername',
                'resetPasswordAllowed','passwordPolicy','accessTokenLifespan','ssoSessionIdleTimeout','ssoSessionMaxLifespan']
        result = {'settings':{key:realm.get(key) for key in keys}, 'smtp':realm.get('smtpServer'),
                  'profile':admin('/users/profile'), 'actions':admin('/authentication/required-actions')}
        result['flows'] = {alias:admin('/authentication/flows/'+urllib.parse.quote(alias,safe='')+'/executions')
                          for alias in [realm['browserFlow'],realm['registrationFlow']]}
        clients = admin('/clients')
        result['clients'] = sorted([client for client in clients if client['clientId'] in ('innoscale-daily','innoscale-prod')],key=lambda c:c['clientId'])
        return result

    apply(1)
    prod = admin('/clients?clientId=innoscale-prod')[0]
    for origin in ('https://innoscale.cn', 'https://pre.innoscale.cn'):
        if origin + '/api/auth/oidc/callback' not in prod['redirectUris'] or origin not in prod['webOrigins']:
            raise RuntimeError('Missing application callback or origin: ' + origin)
    before = snapshot()
    fixture = 'image-check-' + secrets.token_hex(6)
    password = secrets.token_urlsafe(32) + 'Aa1!'
    admin('/users', {'username':fixture, 'email':fixture+'@example.invalid', 'enabled':True, 'emailVerified':True,
        'attributes':{'acceptance-marker':[fixture]},
        'credentials':[{'type':'password','value':password,'temporary':False}]}, 'POST')
    user_id = admin('/users?exact=true&username='+fixture)[0]['id']
    # List and detail endpoints expose different fields; compare detail to detail.
    user = admin('/users/'+user_id)
    credentials = admin('/users/'+user_id+'/credentials')
    try:
        apply(2)
        after = snapshot()
        current_user = admin('/users/'+user['id'])
        current_credentials = admin('/users/'+user['id']+'/credentials')
        for label, state in [('before', before), ('after', after)]:
            snapshot_file = report / (label + '.json')
            snapshot_file.write_text(json.dumps(state, indent=2))
            snapshot_file.chmod(0o600)
        assert before == after, 'Managed realm/profile/flows/clients changed on second application'
        assert current_user == user, 'Existing test user changed during configuration deployment'
        assert current_credentials == credentials, 'Existing credentials changed during configuration deployment'
        container_name = project + '-keycloak-1'
        live = json.loads(subprocess.check_output(['docker','inspect',container_name]))[0]
        if '--spi-phone-default-service=dummy' not in live['Config']['Cmd']:
            raise RuntimeError('Unexpected SMS provider')
        number = verify_legacy_gate(base, user['email'], password, container_name)
        updated = admin('/users/'+user_id)
        assert updated['attributes']['phoneNumber'][0] in (number, '+86'+number)
        for identifier in (number, user['email']):
            verify_legacy_gate(base, identifier, password, container_name, bound=True)
        verify_legacy_gate(base, user['email'], password, container_name, recovery=True)
        new_email = fixture + '-new@example.invalid'
        try:
            new_phone = verify_legacy_gate(base, new_email, password, container_name, register=True)
            created = admin('/users?exact=true&email='+new_email)
            if len(created) != 1 or created[0]['id'] == user_id:
                raise RuntimeError('Expected a distinct registered user')
            verify_legacy_gate(base, new_phone, password, container_name, bound=True)
        finally:
            for new_user in admin('/users?exact=true&email='+new_email):
                if new_user.get('email') == new_email:
                    admin('/users/'+new_user['id'], method='DELETE')
        smtp = admin()['smtpServer']
        assert smtp.get('ssl') == env.get('KC_SMTP_SSL','true'), 'SMTP implicit TLS setting mismatch'
        assert smtp.get('starttls') == env.get('KC_SMTP_STARTTLS','false'), 'SMTP STARTTLS setting mismatch'
        containers = json.loads(subprocess.check_output(['docker','inspect',project+'-keycloak-1']))
        container = containers[0]
        assert not any(m['Destination'].startswith('/opt/keycloak/themes') or m['Destination'].startswith('/opt/keycloak/providers') for m in container['Mounts']), 'Image content is overridden by a host mount'
        state_hash = hashlib.sha256(json.dumps(after,sort_keys=True).encode()).hexdigest()
        image = json.loads(subprocess.check_output(['docker','image','inspect',env['KC_IMAGE']]))[0]
        labels = image['Config'].get('Labels') or {}
        spec = importlib.util.spec_from_file_location('identity_source_state', kcroot/'image/source-state.py')
        source = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(source)
        source_sha = labels.get('org.innoscale.identity.source-sha256')
        assert source_sha == source.fingerprint(kcroot)['sha256'], 'Candidate image source does not match this checkout; rebuild first'
        result = {'project':project,'image':env['KC_IMAGE'],'imageId':image['Id'],
            'sourceSha256':source_sha,'sourceMatchesCheckout':True,
            'sourceDirty':labels.get('org.innoscale.identity.source-dirty') == 'true',
            'revision':image['Config']['Labels'].get('org.opencontainers.image.revision'),
            'noThemeOrProviderMounts':True,'resetFormVerified':True,'invalidBindingCodeRejected':True,'dummyRegistrationAndLogin':True,'dummyBindingAndBothLogins':True,'legacyEmailReachedPhoneBinding':True,'preAndProdCallbacksVerified':True,'realmApplyIdempotent':True,'flowOrderVerified':True,
            'existingUserPreserved':True,'existingCredentialsPreserved':True,'smtpTlsMatchesEnvironment':True,
            'managedStateSha256':state_hash,'emailsSent':0,'smsSent':0,'port':args.port}
        (report/'result.json').write_text(json.dumps(result,indent=2))
        print(json.dumps(result,indent=2),flush=True)
    finally:
        admin('/users/'+user['id'],method='DELETE')


if __name__ == '__main__':
    main()
