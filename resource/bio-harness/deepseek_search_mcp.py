"""Expose the case-local search relay to OpenCode over MCP stdio (search-content component: optional page text, site/date fields, 502/503/504/timeout fallback, auto-relaxed empty-result fallback)."""
import http.client
import json
import os
import re
import sys
import threading
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


CONTENT_CHARS = int(os.environ.get('BIOAGENT_SEARCH_CONTENT_CHARS', '6000'))
QUERY_LIMIT = 128  # relay limit
SNIPPET_STREAK_THRESHOLD = 4
MAX_CONTENT_COUNT = 4
FALLBACK_MIN_REMAINING_S = 15.0
FALLBACK_HTTP_STATUSES = frozenset({502, 503, 504})
RETRY_BACKOFFS = (2.0, 6.0)

SNIPPET_STREAK_HINT = (
    '\n[hint: >=4 consecutive snippet-only searches — use need_content=true (count<=4) '
    'or bio_tools.py findpaper/oa/paper to retrieve full text.]'
)
FALLBACK_502_NOTE = (
    '[note: full-content fetch exhausted HTTP 502 retries; fell back to search snippets (need_content=false).]\n'
)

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

_RELAX_TRIGGER_RE = re.compile(r'["\'()]|\b(?:AND|OR|NOT)\b|\b(?:site|filetype|inurl|intitle):', re.IGNORECASE)
_BOOL_OP_RE = re.compile(r'\b(?:AND|OR|NOT)\b')
_SITE_FILTER_RE = re.compile(r'(?i)\b(?:site|filetype|inurl|intitle):[^\s"\'()]+')
_PUNCT_SPLIT_RE = re.compile(r'[\"\'()\[\]{},;:!?/\\=+*~^|<>@#$`]+')

_STATE_LOCK = threading.Lock()
_CONSECUTIVE_SNIPPET_CALLS = 0

TOOL = {
    'name': 'search',
    'description': ('Search public web sources with DeepSeek official web search. Each result has title, URL, site, '
                    'date and a snippet. Set need_content=true to also receive the extracted page text (up to about '
                    f'{CONTENT_CHARS} characters per result); use it when the detail you need (a value, table entry, '
                    'method parameter, sequence identifier) is unlikely to be in a snippet, or when the page cannot be '
                    'fetched directly. Request at most 4 results (count<=4; higher counts are capped at 4) when '
                    'need_content=true.'),
    'inputSchema': {
        'type': 'object',
        'properties': {
            'query': {'type': 'string', 'minLength': 1,
                      'description': 'search terms, up to 128 characters (a longer query is shortened to its first 128)'},
            'count': {'type': 'integer', 'minimum': 1, 'maximum': 10, 'default': 8},
            'need_content': {'type': 'boolean', 'default': False},
        },
        'required': ['query'],
        'additionalProperties': False,
    },
}


def result(text, *, error=False):
    return {'content': [{'type': 'text', 'text': text}], 'isError': error}


def shorten(query, limit=QUERY_LIMIT):
    """Whitespace-normalised query cut to <= limit chars at a word boundary (no dangling quote or operator)."""
    q = ' '.join(query.split())
    if len(q) <= limit:
        return q
    cut = q[:limit]
    sp = cut.rfind(' ')
    if sp >= limit // 2:
        cut = cut[:sp]
    for _ in range(3):
        cut = cut.rstrip(' ,;:-(')
        for op in (' AND', ' OR', ' NOT'):
            if cut.upper().endswith(op):
                cut = cut[:-len(op)]
    if cut.count('"') % 2:
        i = cut.rfind('"')
        cut = cut[:i] + cut[i + 1:]
    return ' '.join(cut.split())


def should_relax_query(query):
    """Return True if query has >=4 words or quotes/parentheses/Boolean/site operators."""
    if not isinstance(query, str):
        return False
    q = query.strip()
    if not q:
        return False
    return len(q.split()) >= 4 or bool(_RELAX_TRIGGER_RE.search(q))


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


def build_relaxed_query(query, max_tokens=5):
    """Strip site:/filetype: filters, quotes, parens, Boolean AND/OR/NOT, punctuation, and stopwords; keep up to 5 highest-signal deduplicated tokens."""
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
        return ''
    if len(tokens) > max_tokens:
        ranked = sorted(tokens, key=lambda item: (-_token_signal(item[1]), item[0]))
        tokens = sorted(ranked[:max_tokens], key=lambda item: item[0])
    relaxed = ' '.join(tok for _, tok in tokens)
    return shorten(relaxed, QUERY_LIMIT)


def _record_search_mode(requested_nc):
    global _CONSECUTIVE_SNIPPET_CALLS
    with _STATE_LOCK:
        if requested_nc:
            _CONSECUTIVE_SNIPPET_CALLS = 0
            return ''
        _CONSECUTIVE_SNIPPET_CALLS += 1
        if _CONSECUTIVE_SNIPPET_CALLS >= SNIPPET_STREAK_THRESHOLD:
            return SNIPPET_STREAK_HINT
        return ''


def _execute_search(opener, base, headers, query, count, need_content, deadline):
    """Run one logical search with full v48-oc transient HTTP & transport retry resilience.

    Returns (rows, err_kind, err_detail) where err_kind is None on success, or one of:
    'timeout_before_retry', 'http_error', 'transport_error', 'payload_error'.
    """
    payload = json.dumps({'query': query, 'count': count, 'need_content': need_content}).encode()
    retry_statuses = {429, 500, 502, 503, 504}
    backoffs = RETRY_BACKOFFS
    max_attempt = 48.0 if need_content else 25.0
    min_attempt = 10.0 if need_content else 5.0
    for attempt in range(len(backoffs) + 1):
        remaining = deadline - time.monotonic()
        if remaining < 5.0 and attempt > 0:
            return None, 'timeout_before_retry', None
        attempt_timeout = min(max_attempt, max(min_attempt, remaining))
        request = Request(base + '/search', method='POST', data=payload, headers=headers)
        t0 = time.monotonic()
        try:
            with opener.open(request, timeout=attempt_timeout) as response:
                body = json.loads(response.read(8_000_001))
            return body['results'], None, None
        except HTTPError as error:
            if error.code in retry_statuses and attempt < len(backoffs) and (deadline - time.monotonic()) > backoffs[attempt] + 10.0:
                time.sleep(backoffs[attempt])
                continue
            return None, 'http_error', error.code
        except (URLError, TimeoutError, http.client.HTTPException, OSError):
            if attempt < len(backoffs) and (time.monotonic() - t0) < 18.0 and (deadline - time.monotonic()) > backoffs[attempt] + 10.0:
                time.sleep(backoffs[attempt])
                continue
            return None, 'transport_error', None
        except (ValueError, KeyError, TypeError):
            return None, 'payload_error', None
    return None, 'transport_error', None


def search(arguments):
    query, count = arguments.get('query'), arguments.get('count', 8)
    note = ''
    if isinstance(query, str) and len(query) > QUERY_LIMIT:
        query = shorten(query)
        note = f'[Note: query exceeded 128 chars and was shortened to "{query}"; rerun with concise keywords if important terms were dropped.]\n'
    need_content = arguments.get('need_content', False)
    if type(need_content) is not bool:
        return result('need_content must be true or false.', error=True)
    if (not isinstance(query, str) or not query.strip() or len(query) > QUERY_LIMIT
            or type(count) is not int or not 1 <= count <= 10):
        return result('Supply a nonempty query of up to 128 characters and a result count of 1 to 10.', error=True)
    if need_content:
        count = min(count, MAX_CONTENT_COUNT)
    base = os.environ.get('DSH_SEARCH_BASE_URL', '')
    token = os.environ.get('DSH_SEARCH_API_KEY', '')
    target = urlsplit(base)
    if (target.scheme != 'http' or target.hostname != '127.0.0.1' or not target.port or
            target.path != '/v1/tools' or target.username or target.password or
            target.query or target.fragment or not token):
        return result('Case-local search relay is unavailable.', error=True)

    headers = {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token}
    deadline = time.monotonic() + 72.0
    opener = build_opener(ProxyHandler({}), NoRedirect())

    effective_nc = need_content
    fallback_note = ''
    relax_note = ''

    rows, err_kind, err_detail = _execute_search(opener, base, headers, query, count, effective_nc, deadline)

    # If a need_content=True request exhausts HTTP 502/503/504 or transport/timeout retries with remaining >= 15.0s, fall back ONCE to need_content=False.
    should_fallback = effective_nc and (
        (err_kind == 'http_error' and err_detail in FALLBACK_HTTP_STATUSES)
        or err_kind in ('transport_error', 'timeout_before_retry')
    )
    if should_fallback:
        remaining = deadline - time.monotonic()
        if remaining >= FALLBACK_MIN_REMAINING_S:
            effective_nc = False
            if err_kind == 'http_error' and err_detail == 502:
                fallback_note = FALLBACK_502_NOTE
            elif err_kind == 'http_error':
                fallback_note = (
                    f'[note: full-content fetch exhausted HTTP {err_detail} retries; '
                    'fell back to search snippets (need_content=false).]\n'
                )
            else:
                fallback_note = (
                    '[note: full-content fetch timed out / transport failed; '
                    'fell back to search snippets (need_content=false).]\n'
                )
            rows, err_kind, err_detail = _execute_search(opener, base, headers, query, count, effective_nc, deadline)

    if err_kind == 'timeout_before_retry':
        return result('DeepSeek official search timed out before retry.', error=True)
    if err_kind == 'http_error':
        return result(f'DeepSeek official search returned HTTP {err_detail}.', error=True)
    if err_kind is not None:
        return result('DeepSeek official search transport failed.', error=True)

    # Automatic site:-strip + relaxed-query fallback on empty results (HTTP 200 with []).
    if isinstance(rows, list) and len(rows) == 0:
        remaining = deadline - time.monotonic()
        if remaining >= 12.0 and re.search(r'(?i)(?:^|\s)site:\S+', query):
            no_site = ' '.join(re.sub(r'(?i)(?:^|\s)site:\S+', ' ', query).split()).strip()
            if no_site and len(no_site) >= 3 and no_site.lower() != ' '.join(query.split()).lower():
                s_rows, s_err_kind, _ = _execute_search(opener, base, headers, no_site, count, False, deadline)
                if s_err_kind is None and isinstance(s_rows, list) and len(s_rows) > 0:
                    rows = s_rows
                    effective_nc = False
                    relax_note = f'[auto-broadened: removed site: filter after 0 results -> "{no_site}"]\n'
        remaining = deadline - time.monotonic()
        if isinstance(rows, list) and len(rows) == 0 and remaining >= FALLBACK_MIN_REMAINING_S and should_relax_query(query):
            relaxed = build_relaxed_query(query)
            if relaxed and relaxed.lower() != ' '.join(query.split()).lower():
                r_rows, r_err_kind, _ = _execute_search(opener, base, headers, relaxed, count, False, deadline)
                if r_err_kind is None and isinstance(r_rows, list) and len(r_rows) > 0:
                    rows = r_rows
                    effective_nc = False
                    relax_note = f'[auto-relaxed query: "{relaxed}"]\n'

    out = []
    for row in rows:
        item = {'title': row.get('title'), 'url': row.get('url'), 'site': row.get('site_name'),
                'date': row.get('date'), 'snippet': row.get('snippet')}
        if effective_nc:
            text = row.get('content') or ''
            item['content'] = text[:CONTENT_CHARS] + (' [truncated]' if len(text) > CONTENT_CHARS else '')
        out.append(item)
    streak_note = _record_search_mode(requested_nc=need_content)
    return result(note + fallback_note + relax_note + json.dumps(out, ensure_ascii=False) + streak_note)


def handle(message):
    if 'id' not in message:
        return None
    method = message.get('method')
    parameters = message.get('params') or {}
    reply = {'jsonrpc': '2.0', 'id': message['id']}
    if method == 'initialize':
        value = {'protocolVersion': parameters.get('protocolVersion', '2024-11-05'),
                 'capabilities': {'tools': {}},
                 'serverInfo': {'name': 'deepseek-official-search', 'version': '1.2.0'}}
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
            return  # JSON-RPC notification: no response expected
        emit({
            'jsonrpc': '2.0',
            'id': req_id,
            'error': {'code': -32603, 'message': f'MCP request error: {type(exc).__name__}'},
        })


if __name__ == '__main__':
    # Run tools/call on daemon threads so parallel searches do not queue behind each other
    # and the MCP server exits cleanly on stdin EOF without hanging on in-flight requests.
    for line in sys.stdin:
        try:
            message = json.loads(line)
        except ValueError:
            emit({'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Invalid MCP request'}})
            continue
        if isinstance(message, dict) and message.get('method') == 'tools/call':
            threading.Thread(target=serve, args=(message,), daemon=True).start()
        else:
            serve(message)
