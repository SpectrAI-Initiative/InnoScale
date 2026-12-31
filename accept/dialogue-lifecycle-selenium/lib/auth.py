"""Login: Keycloak iframe (email+password) or inject ACCEPT_COOKIE."""

from __future__ import annotations

import logging
import re
import time
from urllib.parse import urlparse

from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from lib.api_client import BrowserApi
from lib.browser import parse_cookie_header

log = logging.getLogger("accept.auth")


def ensure_logged_in(driver: WebDriver, cfg: AcceptConfig, timeout: float = 90) -> None:
    driver.get(cfg.base_url + "/")
    if cfg.mock_mode:
        # Vite mock mode (VITE_API_MOCK=1) starts signed in on ws_demo.
        pass
    elif cfg.has_cookie:
        _inject_cookies(driver, cfg)
        driver.get(cfg.base_url + "/")
    elif cfg.has_password_login:
        _login_via_keycloak_iframe(driver, cfg, timeout=timeout)
    elif _env_wait_login():
        # Headed accept: operator finishes Keycloak in the Selenium window.
        _wait_manual_login(driver, timeout=max(timeout, float(_env("ACCEPT_WAIT_LOGIN_S", "300") or "300")))
    else:
        raise RuntimeError("No ACCEPT_EMAIL/PASSWORD or ACCEPT_COOKIE (or ACCEPT_WAIT_LOGIN=1)")

    _dismiss_onboarding(driver)
    if not cfg.mock_mode:
        _complete_nickname_if_needed(driver, timeout=30)
        _create_first_workspace_if_needed(driver, timeout=60)
    _wait_workspace(driver, cfg, timeout=timeout)

    api = BrowserApi(driver)
    me = api.me()
    if me.status != 200:
        raise RuntimeError(f"login failed: /api/auth/me → HTTP {me.status} {me.text[:200]}")
    user = (me.body or {}).get("user") or {}
    # Do not log email — opaque id is enough for the accept trail.
    log.info("logged in as id=%s", user.get("id") or "?")
    if user.get("id"):
        _mark_onboarding_skipped_for_user(driver, str(user["id"]))
        _dismiss_onboarding(driver)


def _env(name: str, default: str = "") -> str:
    import os

    return (os.environ.get(name) or default).strip()


def _env_wait_login() -> bool:
    return _env("ACCEPT_WAIT_LOGIN").lower() in {"1", "true", "yes", "on"}


def _wait_manual_login(driver: WebDriver, timeout: float) -> None:
    """Poll /api/auth/me until the operator finishes interactive login."""
    api = BrowserApi(driver)
    deadline = time.time() + timeout
    msg = f"ACCEPT_WAIT_LOGIN: finish sign-in in the Selenium window (timeout={int(timeout)}s)"
    log.info(msg)
    print(msg, flush=True)
    while time.time() < deadline:
        try:
            if api.me().status == 200:
                print("ACCEPT_WAIT_LOGIN: session ready", flush=True)
                return
        except Exception:  # noqa: BLE001 — keep polling through transient nav
            pass
        time.sleep(2)
    raise RuntimeError(f"manual login timed out after {int(timeout)}s")


def cookie_header_from_driver(driver: WebDriver) -> str:
    """Build an ACCEPT_COOKIE header from the live Selenium jar (session cookies)."""
    wanted = ("INNOSCALE_session", "INNOSCALE_session_sig")
    parts = []
    for c in driver.get_cookies():
        if c.get("name") in wanted:
            parts.append(f"{c['name']}={c['value']}")
    if len(parts) < 2:
        raise RuntimeError("Selenium jar missing INNOSCALE_session / INNOSCALE_session_sig")
    return "; ".join(parts)


def _inject_cookies(driver: WebDriver, cfg: AcceptConfig) -> None:
    # Must be on the origin before add_cookie.
    driver.get(cfg.base_url + "/")
    host = urlparse(cfg.base_url).hostname or "127.0.0.1"
    for item in parse_cookie_header(cfg.cookie):
        cookie = {
            "name": item["name"],
            "value": item["value"],
            "path": "/",
        }
        # Local gateway is HTTP; do not force Secure.
        try:
            driver.add_cookie(cookie)
        except Exception as exc:  # noqa: BLE001 — surface which cookie failed
            log.warning("add_cookie %s failed: %s", item["name"], exc)
    log.info("injected %d cookies for host=%s", len(parse_cookie_header(cfg.cookie)), host)


def _login_via_keycloak_iframe(driver: WebDriver, cfg: AcceptConfig, timeout: float) -> None:
    wait = WebDriverWait(driver, timeout)
    # Guest rail login chip
    login_btn = wait.until(
        EC.element_to_be_clickable(
            (By.CSS_SELECTOR, "button.railacct.guest-login-chip, button[aria-label='登录 InnoScale'], button.guest-login-mobile")
        )
    )
    login_btn.click()

    # Same-origin /auth: the form is in the dialog's iframe. A login page on
    # another origin (pre.innoscale.cn → https://innoscale.cn/auth) cannot be
    # framed, so the whole window goes there instead.
    wait.until(lambda d: _login_form_frame(d) is not None)
    frame = _login_form_frame(driver)
    if frame is not False:
        driver.switch_to.frame(frame)

    # Username step (browser-idf: auth-username-form first)
    username = wait.until(EC.visibility_of_element_located((By.CSS_SELECTOR, "#username")))
    username.clear()
    username.send_keys(cfg.email)
    driver.find_element(By.CSS_SELECTOR, "#kc-login").click()

    # Password step
    password = wait.until(EC.visibility_of_element_located((By.CSS_SELECTOR, "#password")))
    password.clear()
    password.send_keys(cfg.password)
    driver.find_element(By.CSS_SELECTOR, "#kc-login").click()

    driver.switch_to.default_content()
    # Dialog closes; land on /enter or /workspace/...
    WebDriverWait(driver, timeout).until(
        lambda d: "/workspace/" in d.current_url
        or "/enter" in d.current_url
        or _has_signed_in_rail(d)
    )


def _login_form_frame(driver: WebDriver):
    """The dialog iframe holding the login form, False when the top-level page is the form, None while neither."""
    driver.switch_to.default_content()
    if driver.find_elements(By.CSS_SELECTOR, "#username"):
        return False
    for iframe in driver.find_elements(By.CSS_SELECTOR, "dialog.gld-native iframe, iframe[title='InnoScale 账号']"):
        try:
            driver.switch_to.frame(iframe)
            found = bool(driver.find_elements(By.CSS_SELECTOR, "#username"))
        except Exception:  # noqa: BLE001 — the frame may be navigating away
            found = False
        finally:
            driver.switch_to.default_content()
        if found:
            return iframe
    return None


def _has_signed_in_rail(driver: WebDriver) -> bool:
    try:
        return bool(driver.find_elements(By.CSS_SELECTOR, "button.railacct:not(.guest-login-chip)"))
    except Exception:  # noqa: BLE001
        return False


def _complete_nickname_if_needed(driver: WebDriver, timeout: float = 20) -> None:
    try:
        form = WebDriverWait(driver, 3).until(
            EC.presence_of_element_located((By.CSS_SELECTOR, "form[aria-labelledby='complete-registration-title']"))
        )
    except TimeoutException:
        return
    name_input = form.find_element(By.CSS_SELECTOR, "#register-name")
    name_input.clear()
    name_input.send_keys(f"accept-{int(time.time()) % 100000}")
    form.submit()
    WebDriverWait(driver, timeout).until(
        lambda d: "/workspace/" in d.current_url or _has_signed_in_rail(d) or _first_workspace_form(d)
    )


def _first_workspace_form(driver: WebDriver):
    found = driver.find_elements(By.CSS_SELECTOR, "main.ib-onboard form")
    return found[0] if found else None


def _create_first_workspace_if_needed(driver: WebDriver, timeout: float = 60) -> None:
    """A brand-new account lands on 「创建你的工作空间」 (welcome-screen.tsx) before any workspace exists."""
    try:
        form = WebDriverWait(driver, 3).until(lambda d: _first_workspace_form(d))
    except TimeoutException:
        return
    name = form.find_element(By.CSS_SELECTOR, "input[name='name']")
    name.clear()
    name.send_keys(f"accept-{int(time.time()) % 100000}")
    button = form.find_element(By.CSS_SELECTOR, "button[type='submit']")
    WebDriverWait(driver, 15).until(lambda d: button.is_enabled())
    button.click()
    WebDriverWait(driver, timeout).until(lambda d: "/workspace/" in d.current_url)
    log.info("created the account's first workspace through the welcome screen")


def _mark_onboarding_skipped_for_user(driver: WebDriver, user_id: str) -> None:
    driver.execute_script(
        """
        const userId = arguments[0];
        const payload = JSON.stringify({
          version: 'v2', done: [], skipped: true, updatedAt: new Date().toISOString()
        });
        try {
          // apps/web: scopeKey(`u:${id}`, `onboarding-v2`) → `ib:u:<id>:onboarding-v2`
          localStorage.setItem(`ib:u:${userId}:onboarding-v2`, payload);
          for (const key of Object.keys(localStorage)) {
            if (key.includes(userId) && /onboard/i.test(key)) localStorage.setItem(key, payload);
          }
        } catch (_) {}
        """,
        user_id,
    )


def _dismiss_onboarding(driver: WebDriver) -> None:
    # Prefer writing storage so the guide never blocks clicks.
    driver.execute_script(
        """
        try {
          const payload = JSON.stringify({
            version: 'v2', done: [], skipped: true, updatedAt: new Date().toISOString()
          });
          for (const key of Object.keys(localStorage)) {
            if (/onboard/i.test(key)) localStorage.setItem(key, payload);
          }
        } catch (_) {}
        """
    )
    for btn in driver.find_elements(By.CSS_SELECTOR, "button.obg-skip"):
        try:
            btn.click()
        except Exception:  # noqa: BLE001
            pass


def _wait_workspace(driver: WebDriver, cfg: AcceptConfig, timeout: float) -> None:
    started = time.time()
    deadline = started + timeout
    last_reload = started
    while time.time() < deadline:
        url = driver.current_url
        if "/workspace/" in url:
            _dismiss_onboarding(driver)
            return
        if _has_signed_in_rail(driver) and "/enter" not in url:
            # Signed in on `/` while workspaces load → wait for Navigate
            time.sleep(0.2)
            continue
        if "/enter" in url:
            _complete_nickname_if_needed(driver, timeout=10)
            time.sleep(0.2)
            continue
        # Wait briefly for SPA hydration before assuming we need a reload.
        if time.time() - last_reload > 5:
            driver.get(cfg.base_url + "/")
            last_reload = time.time()
        time.sleep(0.25)
    raise TimeoutException(f"did not reach /workspace/* within {timeout}s; url={driver.current_url}")


def workspace_id_from_url(driver: WebDriver) -> str:
    match = re.search(r"/workspace/([^/?#]+)", driver.current_url)
    if not match:
        raise RuntimeError(f"no workspace id in url: {driver.current_url}")
    return match.group(1)
