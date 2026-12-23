"""Expose Tencent Cloud Yuanbao Search (SearchPro, 2025-05-08) to OpenCode over MCP stdio.

Pure Python standard library (zero external dependencies). Credentials are loaded
strictly from runtime environment variables (never hardcoded):
  1. Gateway proxy mode: INNOSCALE_SEARCH_URL (+ optional INNOSCALE_SEARCH_API_KEY)
  2. Bearer API key mode: TENCENT_WSA_API_KEY
  3. CAM TC3-HMAC-SHA256 mode: (TENCENT_WSA_SECRET_ID | TENCENTCLOUD_SECRET_ID)
     and (TENCENT_WSA_SECRET_KEY | TENCENTCLOUD_SECRET_KEY)
     (+ optional TENCENT_WSA_TOKEN | TENCENTCLOUD_TOKEN)
"""
from datetime import datetime, timezone
import hashlib
import hmac
import http.client
import json
import os
import re
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, Request, build_opener


SERVER_INFO = {'name': 'tencent-wsa-search', 'version': '1.0.0'}
TC_HOST = 'wsa.tencentcloudapi.com'
TC_SERVICE = 'wsa'
TC_ACTION = 'SearchPro'
TC_VERSION = '2025-05-08'
BEARER_URL = 'https://api.wsa.cloud.tencent.com/SearchPro'

VALID_CNTS = (10, 20, 30, 40, 50)
REQUEST_TIMEOUT_S = 10.0
TOTAL_CALL_DEADLINE_S = 22.0
RETRY_STATUSES = frozenset({429, 502, 503, 504})
MAX_RESPONSE_BYTES = 8_000_000
LONG_QUERY_WORD_THRESHOLD = 8
RELAX_MAX_TOKENS = 6


def _get_content_budget():
    raw = os.environ.get('BIOAGENT_SEARCH_CONTENT_CHARS', '6000')
    try:
        val = int(raw)
        if val > 0:
            return val
    except (TypeError, ValueError):
        pass
    return 6000


_STOPWORDS = frozenset({
    'a', 'an', 'the', 'and', 'or', 'not', 'of', 'in', 'on', 'to', 'for', 'with', 'from',
    'by', 'at', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'that', 'this',
    'these', 'those', 'it', 'its', 'what', 'which', 'who', 'whom', 'when', 'where', 'why',
    'how', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must',
    'do', 'does', 'did', 'have', 'has', 'had', 'into', 'onto', 'upon', 'over', 'under',
    'between', 'through', 'after', 'before', 'during', 'about', 'above', 'below', 'than',
    'then', 'also', 'only', 'just', 'very', 'more', 'most', 'some', 'any', 'all', 'both',
    'each', 'few', 'many', 'much', 'such', 'other', 'own', 'same', 'so', 'too', 'per',
    'via', 'use', 'used', 'using', 'if', 'but', 'because', 'while', 'until', 'although',
    'our', 'their', 'there', 'they', 'we', 'you', 'your', 'out', 'up', 'down', 'off',
    'no', 'nor', 'like', 'site', 'http', 'https', 'www',
})

_BOOL_OP_RE = re.compile(r'\b(?:AND|OR|NOT)\b')
_SITE_FILTER_RE = re.compile(r'(?i)\b(?:site|filetype|inurl|intitle):[^\s"\'()]+')
_PUNCT_SPLIT_RE = re.compile(r'["\'()\[\]{},;:!?/\\=+*~^|<>@#$`]+')

TOOL = {
    'name': 'search',
    'description': (
        'Search public web sources using Tencent Cloud Yuanbao Search (SearchPro). '
        'Returns structured Markdown results with title, URL, site, date, score, and extracted passage/content. '
        'Concise keyword queries work best; optionally filter by domain (`site`) or select `mode` '
        '(0=web default, 1=vertical authoritative, 2=mixed).'
    ),
    'inputSchema': {
        'type': 'object',
        'properties': {
            'query': {
                'type': 'string',
                'minLength': 1,
                'description': 'Search query terms (concise keywords work best).',
            },
            'count': {
                'type': 'integer',
                'minimum': 1,
                'maximum': 50,
                'default': 10,
                'description': 'Number of results to return (default 10; backend count snapped to 10/20/30/40/50).',
            },
            'mode': {
                'type': 'integer',
                'enum': [0, 1, 2],
                'default': 0,
                'description': 'Search mode: 0=web (default), 1=vertical authoritative, 2=mixed.',
            },
            'site': {
                'type': 'string',
                'description': 'Optional domain restriction passed as Site (e.g. "patents.google.com").',
            },
        },
        'required': ['query'],
    },
}


def result(text, *, error=False):
    return {'content': [{'type': 'text', 'text': text}], 'isError': error}


def snap_cnt(count):
    """Snap requested result count to a valid Tencent SearchPro Cnt in {10, 20, 30, 40, 50}."""
    for v in VALID_CNTS:
        if count <= v:
            return v
    return VALID_CNTS[-1]


def _token_signal(tok):
    score = 0
    if any(c.isdigit() for c in tok):
        score += 6
    if any(c.isupper() for c in tok) and not tok.isupper():
        score += 4
    elif tok.isupper() and len(tok) >= 2:
        score += 5
    if '-' in tok or '_' in tok or '.' in tok:
        score += 3
    score += min(len(tok), 14)
    return score


def build_short_query(query, max_tokens=RELAX_MAX_TOKENS):
    """Extract 5-6 high-signal keywords in original order for long-query empty-result retry."""
    if not isinstance(query, str):
        return ''
    cleaned = _SITE_FILTER_RE.sub(' ', query)
    cleaned = _PUNCT_SPLIT_RE.sub(' ', cleaned)
    cleaned = _BOOL_OP_RE.sub(' ', cleaned)
    tokens = []
    seen = set()
    for raw in cleaned.split():
        tok = raw.strip('._-"\'')
        if not tok:
            continue
        low = tok.lower()
        if low in _STOPWORDS:
            continue
        if tok.isascii() and len(tok) < 2:
            continue
        if low in seen:
            continue
        seen.add(low)
        tokens.append((len(tokens), tok))
    if not tokens:
        return ' '.join(query.split()[:max_tokens])
    if len(tokens) > max_tokens:
        ranked = sorted(tokens, key=lambda item: (-_token_signal(item[1]), item[0]))
        tokens = sorted(ranked[:max_tokens], key=lambda item: item[0])
    return ' '.join(tok for _, tok in tokens)


def _active_secrets():
    """Return non-empty runtime secret values strictly for redaction from error strings."""
    names = (
        'INNOSCALE_SEARCH_API_KEY',
        'TENCENT_WSA_API_KEY',
        'TENCENT_WSA_SECRET_ID',
        'TENCENT_WSA_SECRET_KEY',
        'TENCENT_WSA_TOKEN',
        'TENCENTCLOUD_SECRET_ID',
        'TENCENTCLOUD_SECRET_KEY',
        'TENCENTCLOUD_TOKEN',
    )
    vals = []
    for name in names:
        v = (os.environ.get(name) or '').strip()
        if len(v) >= 6:
            vals.append(v)
    return vals


def _sanitize(text):
    if not isinstance(text, str):
        text = str(text)
    for secret in _active_secrets():
        if secret in text:
            text = text.replace(secret, '[REDACTED]')
    return text


def _normalize_site(raw_site):
    if not isinstance(raw_site, str):
        return ''
    s = raw_site.strip()
    if not s:
        return ''
    if '://' in s:
        parsed = urlsplit(s)
        s = parsed.hostname or ''
    s = s.strip().strip('/')
    return s


def _resolve_auth():
    """Select auth mode in priority order from runtime environment variables."""
    proxy_url = (os.environ.get('INNOSCALE_SEARCH_URL') or '').strip()
    if proxy_url:
        parsed = urlsplit(proxy_url)
        if parsed.scheme not in ('http', 'https') or not parsed.netloc:
            return None, 'Invalid INNOSCALE_SEARCH_URL configuration.'
        # INNOSCALE_SEARCH_API_KEY cannot reach a sandbox: the control plane's
        # assertRuntimeEnvAllowed() refuses any name ending in _API_KEY, so this
        # read was always empty and the gateway got no credential at all. Fall
        # back to the credential the sandbox does carry, which is the one the
        # proxy checks -- the same fallback the skills use.
        api_key = (
            os.environ.get('INNOSCALE_SEARCH_API_KEY')
            or os.environ.get('INNOSCALE_RELAY_API_KEY')
            or ''
        ).strip()
        return {
            'mode': 'gateway',
            'url': proxy_url,
            'api_key': api_key,
        }, None

    wsa_api_key = (os.environ.get('TENCENT_WSA_API_KEY') or '').strip()
    if wsa_api_key:
        return {
            'mode': 'bearer',
            'url': BEARER_URL,
            'api_key': wsa_api_key,
        }, None

    secret_id = (
        os.environ.get('TENCENT_WSA_SECRET_ID')
        or os.environ.get('TENCENTCLOUD_SECRET_ID')
        or ''
    ).strip()
    secret_key = (
        os.environ.get('TENCENT_WSA_SECRET_KEY')
        or os.environ.get('TENCENTCLOUD_SECRET_KEY')
        or ''
    ).strip()
    if secret_id and secret_key:
        token = (
            os.environ.get('TENCENT_WSA_TOKEN')
            or os.environ.get('TENCENTCLOUD_TOKEN')
            or ''
        ).strip()
        return {
            'mode': 'tc3',
            'secret_id': secret_id,
            'secret_key': secret_key,
            'token': token,
        }, None

    return None, (
        'Tencent WSA web search credentials are not configured in the environment. '
        'Set INNOSCALE_SEARCH_URL, TENCENT_WSA_API_KEY, or '
        'TENCENT_WSA_SECRET_ID + TENCENT_WSA_SECRET_KEY '
        '(or TENCENTCLOUD_SECRET_ID + TENCENTCLOUD_SECRET_KEY).'
    )


def _tc3_sign_headers(payload_bytes, secret_id, secret_key, token=''):
    ts = int(time.time())
    date = datetime.fromtimestamp(ts, tz=timezone.utc).strftime('%Y-%m-%d')
    content_type = 'application/json; charset=utf-8'
    canonical_headers = (
        f'content-type:{content_type}\n'
        f'host:{TC_HOST}\n'
        f'x-tc-action:{TC_ACTION.lower()}\n'
    )
    signed_headers = 'content-type;host;x-tc-action'
    hashed_payload = hashlib.sha256(payload_bytes).hexdigest()
    canonical_request = (
        f'POST\n/\n\n{canonical_headers}\n{signed_headers}\n{hashed_payload}'
    )
    credential_scope = f'{date}/{TC_SERVICE}/tc3_request'
    string_to_sign = (
        f'TC3-HMAC-SHA256\n{ts}\n{credential_scope}\n'
        + hashlib.sha256(canonical_request.encode('utf-8')).hexdigest()
    )

    def _hmac_sha256(key_bytes, msg):
        return hmac.new(key_bytes, msg.encode('utf-8'), hashlib.sha256).digest()

    k_date = _hmac_sha256(('TC3' + secret_key).encode('utf-8'), date)
    k_service = _hmac_sha256(k_date, TC_SERVICE)
    k_signing = _hmac_sha256(k_service, 'tc3_request')
    signature = hmac.new(
        k_signing, string_to_sign.encode('utf-8'), hashlib.sha256
    ).hexdigest()

    headers = {
        'Authorization': (
            f'TC3-HMAC-SHA256 Credential={secret_id}/{credential_scope}, '
            f'SignedHeaders={signed_headers}, Signature={signature}'
        ),
        'Content-Type': content_type,
        'Host': TC_HOST,
        'X-TC-Action': TC_ACTION,
        'X-TC-Timestamp': str(ts),
        'X-TC-Version': TC_VERSION,
    }
    if token:
        headers['X-TC-Token'] = token
    return headers


def _build_request(auth, body):
    payload_bytes = json.dumps(body, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    mode = auth['mode']
    if mode == 'gateway':
        headers = {'Content-Type': 'application/json; charset=utf-8'}
        if auth['api_key']:
            headers['Authorization'] = 'Bearer ' + auth['api_key']
        return Request(auth['url'], data=payload_bytes, method='POST', headers=headers)
    if mode == 'bearer':
        headers = {
            'Content-Type': 'application/json; charset=utf-8',
            'Authorization': 'Bearer ' + auth['api_key'],
        }
        return Request(auth['url'], data=payload_bytes, method='POST', headers=headers)
    headers = _tc3_sign_headers(
        payload_bytes, auth['secret_id'], auth['secret_key'], auth.get('token', '')
    )
    return Request(f'https://{TC_HOST}/', data=payload_bytes, method='POST', headers=headers)


def _execute_query(opener, auth, query, mode, api_cnt, site='', deadline=None):
    """Execute one SearchPro request within a hard wall-clock deadline. Returns (pages_list, error_message)."""
    body = {'Query': query, 'Mode': mode, 'Cnt': api_cnt}
    if site:
        body['Site'] = site

    if deadline is None:
        deadline = time.monotonic() + TOTAL_CALL_DEADLINE_S
    for attempt in range(2):
        rem = deadline - time.monotonic()
        if rem <= 1.0:
            return None, 'Tencent WSA search call deadline exceeded.'
        req_timeout = min(REQUEST_TIMEOUT_S, max(1.0, rem - 0.5))
        req = _build_request(auth, body)
        try:
            with opener.open(req, timeout=req_timeout) as resp:
                raw = resp.read(MAX_RESPONSE_BYTES + 1)
                if len(raw) > MAX_RESPONSE_BYTES:
                    return None, 'Tencent WSA search returned an oversized response.'
                data = json.loads(raw.decode('utf-8', errors='replace'))
        except HTTPError as err:
            if err.code in RETRY_STATUSES and attempt == 0 and (deadline - time.monotonic()) > 4.0:
                time.sleep(1.0)
                continue
            return None, f'Tencent WSA search returned HTTP {err.code}.'
        except (URLError, TimeoutError, http.client.HTTPException, OSError) as err:
            return None, f'Tencent WSA search network error: {_sanitize(type(err).__name__)}.'
        except ValueError:
            return None, 'Tencent WSA search returned invalid JSON.'

        if not isinstance(data, dict):
            return None, 'Tencent WSA search returned an unexpected response payload.'

        envelope = data.get('Response') if isinstance(data.get('Response'), dict) else data
        api_err = envelope.get('Error')
        if isinstance(api_err, dict):
            code = _sanitize(api_err.get('Code') or 'UnknownError')
            msg = _sanitize(api_err.get('Message') or 'Upstream API error')
            return None, f'Tencent WSA SearchPro error ({code}): {msg}'

        pages = envelope.get('Pages')
        if pages is None:
            pages = []
        if not isinstance(pages, list):
            return None, 'Tencent WSA search returned a malformed Pages field.'
        return pages, None

    return None, 'Tencent WSA search request failed after retry.'


def _parse_pages(raw_pages):
    parsed = []
    for entry in raw_pages:
        obj = None
        if isinstance(entry, str):
            try:
                obj = json.loads(entry)
            except ValueError:
                continue
        elif isinstance(entry, dict):
            obj = entry
        if not isinstance(obj, dict):
            continue
        title = ' '.join(str(obj.get('title') or '').split()).strip()
        url = str(obj.get('url') or '').strip()
        site = ' '.join(str(obj.get('site') or '').split()).strip()
        date = ' '.join(str(obj.get('date') or '').split()).strip()
        score = obj.get('score')
        passage = str(obj.get('passage') or '').strip()
        content = str(obj.get('content') or '').strip()
        excerpt = passage or content
        excerpt = re.sub(r'[ \t]+', ' ', excerpt)
        excerpt = re.sub(r'\n{3,}', '\n\n', excerpt).strip()
        if not (title or url or excerpt):
            continue
        parsed.append({
            'title': title or '(untitled)',
            'url': url,
            'site': site,
            'date': date,
            'score': score,
            'excerpt': excerpt,
        })
    return parsed


def _format_markdown(query, items, relax_note=''):
    budget = _get_content_budget()
    header = f'{relax_note}## Web Search Results ({len(items)}) for: `{query}`\n'
    if not items:
        return f'{relax_note}No web search results found for: `{query}`.'

    n = len(items)
    remaining_budget = budget
    blocks = [header]

    for idx, item in enumerate(items, start=1):
        left = n - idx + 1
        share = max(180, remaining_budget // left) if remaining_budget > 0 else 0
        lines = [f'### {idx}. {item["title"]}']
        if item['url']:
            lines.append(f'- **URL**: {item["url"]}')
        meta = []
        if item['site']:
            meta.append(f'**Site**: {item["site"]}')
        if item['date']:
            meta.append(f'**Date**: {item["date"]}')
        if isinstance(item['score'], (int, float)) and not isinstance(item['score'], bool):
            meta.append(f'**Score**: {item["score"]:.3f}')
        elif item['score'] not in (None, ''):
            meta.append(f'**Score**: {item["score"]}')
        if meta:
            lines.append('- ' + ' | '.join(meta))

        excerpt = item['excerpt']
        if excerpt and share > 0:
            if len(excerpt) > share:
                cut = excerpt[:share].rstrip()
                sp = cut.rfind(' ')
                if sp >= share * 2 // 3:
                    cut = cut[:sp]
                excerpt_out = cut + ' ... [truncated]'
                remaining_budget = max(0, remaining_budget - len(cut))
            else:
                excerpt_out = excerpt
                remaining_budget = max(0, remaining_budget - len(excerpt))
            lines.append(excerpt_out)
        blocks.append('\n'.join(lines))

    return '\n\n'.join(blocks)


def search(arguments):
    if not isinstance(arguments, dict):
        return result('Arguments must be a JSON object.', error=True)

    raw_query = arguments.get('query')
    if not isinstance(raw_query, str) or not raw_query.strip():
        return result('Supply a non-empty string `query`.', error=True)
    query = ' '.join(raw_query.split())

    raw_count = arguments.get('count', 10)
    if raw_count is None:
        raw_count = 10
    if isinstance(raw_count, bool) or not isinstance(raw_count, int) or raw_count < 1:
        return result('`count` must be a positive integer (1..50).', error=True)
    requested_count = min(raw_count, 50)
    api_cnt = snap_cnt(requested_count)

    raw_mode = arguments.get('mode', 0)
    if raw_mode is None:
        raw_mode = 0
    if isinstance(raw_mode, bool) or not isinstance(raw_mode, int) or raw_mode not in (0, 1, 2):
        return result('`mode` must be 0 (web), 1 (vertical authoritative), or 2 (mixed).', error=True)
    mode = raw_mode

    raw_site = arguments.get('site', '')
    if raw_site is not None and not isinstance(raw_site, str):
        return result('`site` must be a string domain when provided.', error=True)
    site = _normalize_site(raw_site or '')

    auth, auth_err = _resolve_auth()
    if auth_err:
        return result(auth_err, error=True)

    # Respect standard HTTPS_PROXY / HTTP_PROXY / NO_PROXY environment variables.
    opener = build_opener(ProxyHandler())
    call_deadline = time.monotonic() + TOTAL_CALL_DEADLINE_S

    raw_pages, err = _execute_query(
        opener, auth, query, mode, api_cnt, site=site, deadline=call_deadline
    )
    if err:
        return result(err, error=True)

    relax_note = ''
    effective_query = query
    if (
        len(raw_pages) == 0
        and len(query.split()) > LONG_QUERY_WORD_THRESHOLD
        and (call_deadline - time.monotonic()) > 3.0
    ):
        shortened = build_short_query(query, max_tokens=RELAX_MAX_TOKENS)
        if shortened and shortened.lower() != query.lower():
            retry_pages, retry_err = _execute_query(
                opener, auth, shortened, mode, api_cnt, site=site, deadline=call_deadline
            )
            if retry_err is None and isinstance(retry_pages, list) and len(retry_pages) > 0:
                raw_pages = retry_pages
                effective_query = shortened
                relax_note = f'_[Auto-relaxed query after 0 results: "{shortened}"]_\n\n'

    items = _parse_pages(raw_pages)[:requested_count]
    return result(_format_markdown(effective_query, items, relax_note=relax_note))


def handle(message):
    if not isinstance(message, dict) or 'id' not in message:
        return None
    method = message.get('method')
    parameters = message.get('params') or {}
    reply = {'jsonrpc': '2.0', 'id': message['id']}
    if method == 'initialize':
        value = {
            'protocolVersion': parameters.get('protocolVersion', '2024-11-05'),
            'capabilities': {'tools': {}},
            'serverInfo': SERVER_INFO,
        }
    elif method == 'ping':
        value = {}
    elif method == 'tools/list':
        value = {'tools': [TOOL]}
    elif method == 'tools/call' and parameters.get('name') == TOOL['name']:
        value = search(parameters.get('arguments') or {})
    else:
        return {**reply, 'error': {'code': -32601, 'message': 'Unknown method or tool'}}
    return {**reply, 'result': value}


_WRITE = threading.Lock()


def emit(response):
    if response is not None:
        with _WRITE:
            print(json.dumps(response, ensure_ascii=False), flush=True)


def serve(message):
    req_id = message.get('id') if isinstance(message, dict) and 'id' in message else None
    try:
        emit(handle(message))
    except Exception as exc:
        if req_id is None and isinstance(message, dict) and 'id' not in message:
            return
        emit({
            'jsonrpc': '2.0',
            'id': req_id,
            'error': {'code': -32603, 'message': f'MCP request error: {type(exc).__name__}'},
        })


if __name__ == '__main__':
    if hasattr(sys.stdin, 'reconfigure'):
        sys.stdin.reconfigure(encoding='utf-8', errors='replace')
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    # Run tools/call on daemon threads so parallel searches do not queue behind each other.
    # On stdin EOF, briefly drain any in-flight tool calls (supports piped stdio tests)
    # while remaining bounded via daemon threads + timeout.
    active_threads = []
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
        except ValueError:
            emit({'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Invalid MCP request'}})
            continue
        if isinstance(message, dict) and message.get('method') == 'tools/call':
            active_threads = [t for t in active_threads if t.is_alive()]
            t = threading.Thread(target=serve, args=(message,), daemon=True)
            t.start()
            active_threads.append(t)
        else:
            serve(message)
    deadline = time.monotonic() + TOTAL_CALL_DEADLINE_S + 2.0
    for t in active_threads:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        t.join(timeout=remaining)
