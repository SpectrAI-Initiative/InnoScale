#!/usr/bin/env python3
"""Configure the email-only UI in an explicitly selected Keycloak realm.

Requires the registration-resume SPI and innoscale-email theme to be mounted.
KC_ADMIN_PASSWORD supplies the existing administrator credential. SMTP is only
changed when --smtp-file is explicitly passed; never copy daily SMTP to prod.
"""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import urllib.parse
import urllib.request


class Admin:
    def __init__(self, base, realm, username, password):
        self.base = base.rstrip('/')
        self.realm = realm
        body = urllib.parse.urlencode({'client_id': 'admin-cli', 'grant_type': 'password',
                                       'username': username, 'password': password}).encode()
        with urllib.request.urlopen(self.base + '/realms/master/protocol/openid-connect/token', body, timeout=20) as response:
            self.token = json.load(response)['access_token']

    def call(self, path, body=None, method=None):
        request = urllib.request.Request(self.base + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}, method=method)
        with urllib.request.urlopen(request, timeout=20) as response:
            data = response.read()
            return json.loads(data) if data else None


def configure(admin, realm, smtp_file=None):
    p = '/admin/realms/' + urllib.parse.quote(realm, safe='')
    profile = admin.call(p + '/users/profile')
    for attribute in profile['attributes']:
        if attribute['name'] in ('firstName', 'lastName'):
            attribute.pop('required', None)
            attribute['permissions'] = {'view': ['admin'], 'edit': ['admin']}
    admin.call(p + '/users/profile', profile, 'PUT')

    alias = 'innoscale-email-registration'
    flows = admin.call(p + '/authentication/flows')
    if not any(flow['alias'] == alias for flow in flows):
        source = Path(__file__).resolve().parents[1] / 'providers/registration-resume/configure.py'
        spec = importlib.util.spec_from_file_location('registration_resume', source)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        module.configure_flow(admin.call, p, 'registration', alias)

    target = p + '/authentication/flows/' + alias
    executions = admin.call(target + '/executions')
    if not any(e.get('providerId') == 'innoscale-resume-registration' for e in executions):
        raise RuntimeError('Existing innoscale-registration flow does not contain the registration-resume SPI')
    for execution in executions:
        if execution.get('providerId') == 'registration-password-action':
            execution['requirement'] = 'DISABLED'
            admin.call(target + '/executions', execution, 'PUT')

    # Verify ownership before asking for a new password. Keep the native actions.
    for action in admin.call(p + '/authentication/required-actions'):
        if action['alias'] in ('VERIFY_EMAIL', 'UPDATE_PASSWORD'):
            action['enabled'] = True
            action['defaultAction'] = action['alias'] == 'UPDATE_PASSWORD'
            action['priority'] = 10 if action['alias'] == 'VERIFY_EMAIL' else 20
            admin.call(p + '/authentication/required-actions/' + action['alias'], action, 'PUT')

    # Keep ordinary password/MFA checks, but route only safe pending signups
    # back to the verified registration action instead of password recovery.
    # Start from native browser, never inherit P2's phone gate.
    spec = importlib.util.spec_from_file_location('flows', Path(__file__).resolve().parents[1] / 'realm/bootstrap-flows.py')
    flows = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(flows)

    class RealmAdmin:
        def get(self, path):
            return admin.call(p + path)

        def call(self, method, path, body=None, expect=(200, 201, 204)):
            return admin.call(p + path, body, method)

    api = RealmAdmin()
    browser_alias = 'innoscale-email-browser-v3'
    flows.ensure_flow(api, browser_alias, 'browser')
    forms = flows.subflow_alias(api, browser_alias, 'forms')
    for row in flows.executions(api, forms):
        if row.get('providerId') == 'auth-username-password-form' and row['requirement'] != 'DISABLED':
            flows.set_requirement(api, forms, row, 'DISABLED')
    username, password = 'innoscale-email-identifier', 'innoscale-email-password-form'
    flows.add_execution(api, forms, username)
    flows.add_execution(api, forms, password)
    flows.place_after(api, forms, username, None)
    flows.place_after(api, forms, password, username)
    flows.place_after(api, forms, '2FA', password)
    if [flows.label(row) for row in flows.visible(api, forms)] != [username, password, '2FA']:
        raise RuntimeError('Unexpected active email browser steps')

    settings = {'loginTheme': 'innoscale-email', 'registrationFlow': alias,
                'registrationAllowed': True, 'registrationEmailAsUsername': True,
                'loginWithEmailAllowed': True, 'verifyEmail': True, 'resetPasswordAllowed': True,
                'browserFlow': browser_alias}
    if smtp_file:
        smtp = json.loads(Path(smtp_file).read_text())
        if not smtp.get('host') or (smtp.get('auth') == 'true' and not smtp.get('password')):
            raise ValueError('SMTP configuration is incomplete')
        settings['smtpServer'] = smtp
    admin.call(p, settings, 'PUT')
    result = admin.call(p)
    print('Email UI configured:', result['realm'], result['loginTheme'], result['registrationFlow'])
    print('SMTP sender:', result.get('smtpServer', {}).get('from', '(unchanged)'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', required=True, help='Explicit Keycloak base URL, including /auth if proxied')
    parser.add_argument('--realm', default='innoscale')
    parser.add_argument('--user', default='admin')
    parser.add_argument('--smtp-file', help='Optional private SMTP JSON; omit to preserve this realm\'s SMTP')
    args = parser.parse_args()
    password = os.environ.get('KC_ADMIN_PASSWORD')
    if not password:
        parser.error('KC_ADMIN_PASSWORD must contain the existing administrator credential')
    configure(Admin(args.base, args.realm, args.user, password), args.realm, args.smtp_file)


if __name__ == '__main__':
    main()
