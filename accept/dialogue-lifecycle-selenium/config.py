"""Environment for dialogue-lifecycle Selenium acceptance against local Daily stack.

Aligned with docs/对话生命周期验收.md §3 and scripts/accept-opencode-*.mjs.
Missing auth env → scenarios SKIP (未执行), not functional failure.
"""

from __future__ import annotations

import os
from dataclasses import dataclass


def _env(name: str, default: str = "") -> str:
    return (os.environ.get(name) or default).strip()


def _bool(name: str, default: bool = False) -> bool:
    raw = _env(name)
    if not raw:
        return default
    return raw.lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class AcceptConfig:
    base_url: str
    api_url: str
    email: str
    password: str
    cookie: str
    headless: bool
    browser: str
    cold_ready_timeout_s: float
    hot_timeout_s: float
    enable_billing: bool
    enable_drift: bool
    enable_perf: bool
    skip_prompt: bool
    workspace_id: str
    force_release: bool
    mock_mode: bool = False
    email2: str = ""
    password2: str = ""
    chrome_binary: str = ""
    chromedriver: str = ""
    chrome_user_data_dir: str = ""
    chrome_debugger_address: str = ""

    @property
    def has_password_login(self) -> bool:
        return bool(self.email and self.password)

    @property
    def has_cookie(self) -> bool:
        return bool(self.cookie)

    @property
    def can_auth(self) -> bool:
        wait = _bool("ACCEPT_WAIT_LOGIN")
        return self.mock_mode or self.has_password_login or self.has_cookie or wait

    @property
    def missing_auth(self) -> list[str]:
        if self.can_auth:
            return []
        return ["ACCEPT_EMAIL+ACCEPT_PASSWORD 或 ACCEPT_COOKIE 或 ACCEPT_WAIT_LOGIN=1"]


def load_config() -> AcceptConfig:
    checkpoints = _env("SANDBOX_CHECKPOINTS", "off") or "off"
    return AcceptConfig(
        base_url=_env("ACCEPT_BASE_URL", "http://127.0.0.1:3000").rstrip("/"),
        api_url=_env("ACCEPT_API_URL", "http://127.0.0.1:8787").rstrip("/"),
        email=_env("ACCEPT_EMAIL"),
        password=_env("ACCEPT_PASSWORD"),
        cookie=_env("ACCEPT_COOKIE"),
        headless=_bool("ACCEPT_HEADLESS", True),
        browser=_env("ACCEPT_BROWSER", "edge").lower(),
        cold_ready_timeout_s=float(_env("ACCEPT_COLD_READY_TIMEOUT_S", "90") or "90"),
        hot_timeout_s=float(_env("ACCEPT_HOT_TIMEOUT_S", "30") or "30"),
        enable_billing=_bool("ACCEPT_ENABLE_BILLING"),
        enable_drift=_bool("ACCEPT_ENABLE_DRIFT"),
        enable_perf=_bool("ACCEPT_ENABLE_PERF"),
        skip_prompt=_bool("ACCEPT_SKIP_PROMPT"),
        workspace_id=_env("WORKSPACE_ID") or _env("ACCEPT_WORKSPACE_ID"),
        force_release=checkpoints not in {"", "off"},
        mock_mode=_bool("ACCEPT_MOCK_MODE"),
        email2=_env("ACCEPT_EMAIL_2"),
        password2=_env("ACCEPT_PASSWORD_2"),
        chrome_binary=_env("ACCEPT_CHROME_BINARY"),
        chromedriver=_env("ACCEPT_CHROMEDRIVER"),
        chrome_user_data_dir=_env("ACCEPT_CHROME_USER_DATA_DIR"),
        chrome_debugger_address=_env("ACCEPT_CHROME_DEBUGGER_ADDRESS"),
    )
