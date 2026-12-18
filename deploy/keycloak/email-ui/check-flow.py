#!/usr/bin/env python3
"""Local-only, no-mail integration check for pending/normal email login states."""
import argparse
import http.cookiejar
from html.parser import HTMLParser
import importlib.util
import os
from pathlib import Path
import secrets
import urllib.error
import urllib.parse
import urllib.request
import uuid


class Page(HTMLParser):
    def __init__(self, html):
        super().__init__()
        self.action = None
        self.resume_registration = False
        self.password = False
        self.recover_password = False
        self.setup_password = False
        self.feed(html)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'form' and attrs.get('id') == 'kc-form-login':
            self.action = attrs.get('action')
        if attrs.get('id') == 'is-registration-transition' and attrs.get('data-resume') == 'true':
            self.resume_registration = True
        if tag == 'input' and attrs.get('name') == 'password':
            self.password = True
        if attrs.get('id') == 'is-resume-password':
            self.recover_password = True
        if attrs.get('id') == 'kc-passwd-update-form':
            self.setup_password = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base', default='http://127.0.0.1:3400/auth')
    parser.add_argument('--user', default='replica-admin')
    args = parser.parse_args()
    url = urllib.parse.urlparse(args.base)
    if url.hostname not in ('127.0.0.1', 'localhost'):
        parser.error('This fixture check is restricted to loopback; never run it against production')
    spec = importlib.util.spec_from_file_location('email_configure', Path(__file__).with_name('configure.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    admin = module.Admin(args.base, 'innoscale', args.user, os.environ['KC_ADMIN_PASSWORD'])
    path = '/admin/realms/innoscale/users'
    created = []
    origin = urllib.parse.urlunparse((url.scheme, url.netloc, '', '', '', ''))
    try:
        for label, verified, credential, enabled in [('unverified', False, False, True), ('verified-no-password', True, False, True), ('normal', True, True, True), ('unverified-with-password', False, True, True), ('disabled', False, False, False)]:
            email = 'email-ui-' + label + '-' + uuid.uuid4().hex[:10] + '@example.invalid'
            actions = [] if credential else (['UPDATE_PASSWORD'] if verified else ['VERIFY_EMAIL', 'UPDATE_PASSWORD'])
            user = {'username': email, 'email': email, 'enabled': enabled, 'emailVerified': verified, 'requiredActions': actions}
            if credential:
                user['credentials'] = [{'type': 'password', 'value': secrets.token_urlsafe(32), 'temporary': False}]
            admin.call(path, user, 'POST')
            saved = admin.call(path + '?exact=true&username=' + urllib.parse.quote(email))
            created.append(saved[0]['id'])
            jar = http.cookiejar.CookieJar()
            opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
            page = Page(opener.open(origin + '/api/auth/oidc/start?next=/enter', timeout=10).read().decode())
            assert page.action, label + ': identifier form missing'
            # Mirror browser Secure-cookie treatment for loopback in this probe only.
            for cookie in jar:
                if cookie.domain in ('127.0.0.1', 'localhost', 'localhost.local'):
                    cookie.secure = False
            request = urllib.parse.urlencode({'username': email, 'login': 'Continue'}).encode()
            try:
                response = opener.open(urllib.parse.urljoin(origin, page.action), request, timeout=10)
            except urllib.error.HTTPError as error:
                response = error
            result = Page(response.read().decode())
            expected = {'unverified': result.resume_registration and not result.recover_password and not result.setup_password,
                        # A verified account that never set a password is NOT allowed
                        # to reach UPDATE_PASSWORD from the sign-in box alone: it must
                        # re-prove ownership through the same mail.
                        'verified-no-password': result.resume_registration and not result.setup_password and not result.recover_password,
                        'normal': result.password and not result.resume_registration and not result.recover_password and not result.setup_password,
                        'unverified-with-password': result.password and not result.resume_registration,
                        'disabled': not result.resume_registration and not result.recover_password and not result.password and not result.setup_password}
            assert expected[label], label + ': wrong continuation route'
            assert not any(cookie.name == 'INNOSCALE_session' for cookie in jar), 'Identifier-only login issued a session'
            print('PASS:', label, '(no email, no application session)')
    finally:
        for user_id in created:
            admin.call(path + '/' + user_id, method='DELETE')


if __name__ == '__main__':
    main()
