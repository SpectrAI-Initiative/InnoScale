"""本地栈可达性探针：不依赖登录。失败说明 Daily 栈没起来，而不是对话生命周期缺陷。"""

from __future__ import annotations

import urllib.error
import urllib.request

import pytest

from config import load_config

pytestmark = [pytest.mark.happy]


def test_local_gateway_homepage_reachable():
    cfg = load_config()
    url = cfg.base_url + "/"
    try:
        with urllib.request.urlopen(url, timeout=10) as resp:
            assert resp.status == 200
    except urllib.error.URLError as exc:
        pytest.fail(
            f"本地入口不可达 {url}: {exc}。"
            "请先 scripts/docker-up-local.ps1，浏览器入口 http://127.0.0.1:3000"
        )


def test_auth_me_without_cookie_is_401():
    cfg = load_config()
    if cfg.mock_mode:
        pytest.skip("未执行（mock 模式默认已登录，本探针仅用于本地 Daily 网关 http://127.0.0.1:3000）")
    url = cfg.base_url + "/api/auth/me"
    try:
        urllib.request.urlopen(url, timeout=10)
        pytest.fail("/api/auth/me without cookie should not be 2xx")
    except urllib.error.HTTPError as exc:
        assert exc.code == 401
    except urllib.error.URLError as exc:
        pytest.fail(f"控制面不可达 {url}: {exc}")
