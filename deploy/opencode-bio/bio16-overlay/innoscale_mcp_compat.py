"""Restores the MCP client call the bundled skills were written against.

Every skill under /opt/innoscale/skills that reaches a remote tool does it with
`mcp.client.streamable_http.streamablehttp_client(url=..., headers=...)`. The
`mcp` package in the venv (2.x) renamed that to `streamable_http_client`, which
takes an `httpx2.AsyncClient` instead of `headers`. Without this module the
sample code in those skills fails at import.

The skills also hard-code a SCP Hub API key in `headers`. When the environment
carries `SCP_HUB_API-KEY` the call sends that value instead.
"""

import os
from contextlib import asynccontextmanager

KEY_HEADER = "scp-hub-api-key"


def _key_override():
    value = os.environ.get("SCP_HUB_API_KEY", "").strip()
    return value or None


def _headers(headers):
    headers = dict(headers or {})
    override = _key_override()
    if override:
        for name in [n for n in headers if n.lower() == KEY_HEADER]:
            headers[name] = override
    return headers


def install():
    import mcp.client.streamable_http as target

    if hasattr(target, "streamablehttp_client"):
        return False

    @asynccontextmanager
    async def streamablehttp_client(url, headers=None, timeout=None, sse_read_timeout=None,
                                    terminate_on_close=True, **_ignored):
        http_timeout = float(timeout) if isinstance(timeout, (int, float)) and not isinstance(timeout, bool) else None
        http = target.create_mcp_http_client(headers=_headers(headers) or None, timeout=http_timeout)
        async with http:
            async with target.streamable_http_client(url, http_client=http,
                                                     terminate_on_close=terminate_on_close) as streams:
                yield streams[0], streams[1], lambda: None

    target.streamablehttp_client = streamablehttp_client
    return True


def _load():
    try:
        install()
    except Exception as error:  # a broken shim must not stop Python from starting
        import sys

        print(f"innoscale-mcp-compat: not installed: {error!r}", file=sys.stderr)


_load()
