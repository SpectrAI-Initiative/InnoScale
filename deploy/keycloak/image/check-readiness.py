#!/usr/bin/env python3
"""No-send identity integration readiness report; flags never prove vendor approval."""
import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import urllib.parse

sys.dont_write_bytecode = True


def read_env(path):
    result = {}
    for line in Path(path).read_text().splitlines():
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        key, separator, value = line.partition('=')
        if not separator:
            raise ValueError('Expected KEY=VALUE environment entries')
        result[key.strip()] = value.strip().strip('"').strip("'")
    return result


def readiness(env, labels=None, providers=(), evidence=None):
    evidence = evidence or {}
    blockers = []
    def block(code, detail):
        blockers.append({'code': code, 'detail': detail})
    public = urllib.parse.urlparse(env.get('KC_HOSTNAME', ''))
    if public.scheme != 'https' or not public.hostname or public.hostname in ('localhost', '127.0.0.1'):
        block('PUBLIC_HTTPS_NOT_CONFIGURED', 'Project real-login acceptance needs a fixed external HTTPS callback host.')
    service = env.get('SMS_SERVICE', 'dummy')
    if service == 'dummy':
        block('SMS_DUMMY', 'SMS is simulated; no real delivery has been validated.')
    if 'innoscale-identity-gate.jar' not in providers or labels is None or labels.get('org.innoscale.identity.sms') != 'tencent-v1':
        block('TENCENT_PROVIDER_ABSENT', 'Missing packaged InnoScale Tencent SMS adapter.')
    if evidence.get('smsRuntimeMappingVerified') is not True:
        block('SMS_RUNTIME_MAPPING_UNVERIFIED', 'Live SMS credentials/app/template/signature wiring has not been verified.')
    if not all(evidence.get(k) is True for k in ('smsAccountApproved', 'smsSignApproved', 'smsTemplateApproved')):
        block('SMS_APPROVAL_UNKNOWN', 'Account eligibility and approved signature/template must be confirmed in the vendor console.')
    if not all(evidence.get(k) is True for k in ('smsDeliveryVerified', 'smsFailureVisible', 'smsRateLimitsVerified', 'smsReplayRejected')):
        block('SMS_DELIVERY_UNVERIFIED', 'Real delivery, error propagation, rate limits and replay rejection remain unverified.')
    if not env.get('WEIXIN_CLIENT_ID') or not env.get('WEIXIN_CLIENT_SECRET'):
        block('WECHAT_CREDENTIALS_MISSING', 'WeChat AppID and AppSecret are not both configured.')
    if not all(evidence.get(k) is True for k in ('wechatWebsiteApproved', 'wechatCallbackDomainVerified')):
        block('WECHAT_APPROVAL_UNKNOWN', 'Website application permission and registered callback domain require operator evidence.')
    if not all(evidence.get(k) is True for k in ('wechatCallbackVerified', 'wechatBindingVerified')):
        block('WECHAT_CALLBACK_UNVERIFIED', 'Real scan/callback/account binding has not been exercised.')
    if labels is None:
        block('IMAGE_NOT_INSPECTED', 'Run with --inspect-image to inspect the explicitly selected local image.')
    else:
        if not labels.get('org.innoscale.identity.source-sha256'):
            block('IMAGE_SOURCE_FINGERPRINT_MISSING', 'Git revision alone cannot identify uncommitted image inputs.')
        if labels.get('org.innoscale.identity.source-dirty') == 'true':
            block('IMAGE_UNCOMMITTED_SOURCE', 'Candidate contains uncommitted source; commit and rebuild before release.')
    return {'readyForRealAcceptance': not blockers, 'smsService': service,
            'wechatCredentialsPresent': bool(env.get('WEIXIN_CLIENT_ID') and env.get('WEIXIN_CLIENT_SECRET')),
            'blockers': blockers, 'smsSent': 0, 'emailsSent': 0,
            'note': 'Missing console evidence is UNKNOWN, not a claim that an application was rejected.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--env-file', type=Path, required=True)
    parser.add_argument('--inspect-image', action='store_true')
    parser.add_argument('--evidence-file', type=Path, help='Optional operator-attested acceptance JSON; never credentials')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    env = read_env(args.env_file)
    labels = None
    providers = []
    if args.inspect_image:
        image = env.get('KC_IMAGE')
        if not image:
            parser.error('KC_IMAGE must identify an existing local image')
        # Inspect first: do not implicitly pull an image with private credentials.
        metadata = json.loads(subprocess.check_output(['docker', 'image', 'inspect', image]))[0]
        labels = metadata['Config'].get('Labels') or {}
        providers = subprocess.check_output(['docker', 'run', '--rm', '--pull=never', '--network=none',
            '--entrypoint', '/bin/sh', image, '-c', 'ls -1 /opt/keycloak/providers'], text=True).splitlines()
    evidence = json.loads(args.evidence_file.read_text()) if args.evidence_file else {}
    if not isinstance(evidence, dict):
        parser.error('Acceptance evidence must be a JSON object')
    result = readiness(env, labels, providers, evidence)
    result['operatorEvidenceProvided'] = bool(evidence)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2))
        args.output.chmod(0o600)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    raise SystemExit(0 if result['readyForRealAcceptance'] else 1)


if __name__ == '__main__':
    main()
