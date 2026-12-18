import importlib.util
from pathlib import Path
import tempfile
import unittest


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(file))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


readiness = load('readiness', 'check-readiness.py')
source = load('source_state', 'source-state.py')


class ReadinessTests(unittest.TestCase):
    def test_dummy_and_missing_credentials_never_report_real_acceptance_ready(self):
        result = readiness.readiness({'SMS_SERVICE': 'dummy', 'KC_SMTP_PASSWORD': 'must-not-appear'})
        self.assertFalse(result['readyForRealAcceptance'])
        self.assertIn('SMS_DUMMY', {b['code'] for b in result['blockers']})
        self.assertIn('WECHAT_CREDENTIALS_MISSING', {b['code'] for b in result['blockers']})
        self.assertNotIn('must-not-appear', str(result))
        self.assertEqual(result['smsSent'], 0)

    def test_credentials_alone_do_not_prove_approval_or_delivery(self):
        result = readiness.readiness({'SMS_SERVICE': 'tencent', 'WEIXIN_CLIENT_ID': 'id', 'WEIXIN_CLIENT_SECRET': 'secret', 'KC_HOSTNAME': 'https://identity-daily.example/auth'},
            {'org.innoscale.identity.sms':'tencent-v1','org.innoscale.identity.source-sha256': 'hash', 'org.innoscale.identity.source-dirty': 'false'},
            ['innoscale-identity-gate.jar'])
        codes = {b['code'] for b in result['blockers']}
        self.assertIn('SMS_APPROVAL_UNKNOWN', codes)
        self.assertIn('SMS_DELIVERY_UNVERIFIED', codes)
        self.assertIn('WECHAT_CALLBACK_UNVERIFIED', codes)
        self.assertFalse(result['readyForRealAcceptance'])

    def test_dirty_image_remains_blocked_even_with_operator_evidence(self):
        flags = ['smsRuntimeMappingVerified', 'smsAccountApproved', 'smsSignApproved', 'smsTemplateApproved',
                 'smsDeliveryVerified', 'smsFailureVisible', 'smsRateLimitsVerified', 'smsReplayRejected',
                 'wechatWebsiteApproved', 'wechatCallbackDomainVerified', 'wechatCallbackVerified', 'wechatBindingVerified']
        result = readiness.readiness({'SMS_SERVICE': 'tencent', 'WEIXIN_CLIENT_ID': 'id', 'WEIXIN_CLIENT_SECRET': 'secret', 'KC_HOSTNAME': 'https://identity-daily.example/auth'},
            {'org.innoscale.identity.sms':'tencent-v1','org.innoscale.identity.source-sha256': 'hash', 'org.innoscale.identity.source-dirty': 'true'},
            ['innoscale-identity-gate.jar'], dict.fromkeys(flags, True))
        self.assertEqual([b['code'] for b in result['blockers']], ['IMAGE_UNCOMMITTED_SOURCE'])

    def test_source_fingerprint_excludes_local_secrets_and_build_artifacts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root/'realm').mkdir()
            (root/'realm/realm.yaml').write_text('enabled: true')
            before = source.fingerprint(root)
            for name in ['.env.local', 'private.env', 'smtp-private.json', 'build.jar']:
                (root/'realm'/name).write_text('secret')
            self.assertEqual(source.fingerprint(root), before)
            (root/'realm/realm.yaml').write_text('enabled: false')
            self.assertNotEqual(source.fingerprint(root)['sha256'], before['sha256'])


if __name__ == '__main__':
    unittest.main()
