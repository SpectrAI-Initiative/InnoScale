"""Agent runtime surface: cold panel, continue, quota/billing cards, OpenCode slot."""

from __future__ import annotations

import logging
import time

from selenium.common.exceptions import (
    ElementClickInterceptedException,
    StaleElementReferenceException,
    TimeoutException,
)
from selenium.webdriver.common.by import By
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

log = logging.getLogger("accept.runtime")


class RuntimePage:
    ROOT = (By.CSS_SELECTOR, "[data-testid='agent-runtime']")
    CONTINUE = (
        By.XPATH,
        "//button[@data-testid='cold-wake-btn' or @data-testid='cold-continue-btn'"
        " or contains(.,'仅启动') or contains(.,'Start only')"
        " or contains(.,'启动沙箱并继续对话') or contains(.,'Start the sandbox and continue')"
        " or contains(.,'恢复云主机并继续对话') or contains(.,'Restore cloud host and continue')]",
    )
    QUOTA_TITLE = (
        By.XPATH,
        "//*[@data-testid='quota-footer']"
        " | //*[contains(.,'已达到并发上限') or contains(.,'Concurrency limit reached')"
        " or contains(.,'台主机都在忙') or contains(.,'hosts are busy')"
        " or contains(.,'并发主机已达上限') or contains(.,'Platform capacity reached')]",
    )
    # Either Billing card: an empty balance, arrears pause, or an administrator suspension.
    BILLING_TITLE = (By.XPATH, "//*[contains(.,'算力余额不足') or contains(.,'insufficient compute balance')"
                               " or contains(.,'算力账户已欠费') or contains(.,'compute account is in arrears')"
                               " or contains(.,'计费账户已停用') or contains(.,'billing account is suspended')]")
    SLOT = (By.CSS_SELECTOR, "#opencode-slot, [data-testid='opencode-slot']")
    NATIVE_CHAT = (By.CSS_SELECTOR, "[data-testid='opencode-chat']")
    COLD_ECHO = (By.CSS_SELECTOR, "[data-testid='cold-history'], [data-testid='cold-history-echo']")
    COLD_CONTINUE_BTN = (By.CSS_SELECTOR, "[data-testid='cold-wake-btn'], [data-testid='cold-continue-btn']")
    STATE = (By.CSS_SELECTOR, "[data-testid='agent-runtime-state']")
    CONNECTION_BANNER = (By.CSS_SELECTOR, "[data-testid='agent-connection-banner']")
    GATEWAY_LOST = (By.CSS_SELECTOR, "[data-testid='agent-gateway-lost']")
    CARD = (By.CSS_SELECTOR, "[data-testid='agent-runtime-card'], [data-testid='quota-footer']")

    def __init__(self, driver: WebDriver, timeout: float = 30) -> None:
        self.driver = driver
        self.wait = WebDriverWait(driver, timeout)

    def wait_present(self, session_id: str | None = None, timeout: float | None = None) -> None:
        limit = timeout if timeout is not None else 30
        if session_id:
            # origin/main does not set data-session-id on [data-testid='agent-runtime'];
            # wait for ROOT, and if data-session-id IS present on it, require it to match.
            def _root_ready(drv: WebDriver):
                els = drv.find_elements(*self.ROOT)
                if not els:
                    return False
                attr = els[0].get_attribute("data-session-id")
                return attr is None or attr == "" or attr == session_id

            WebDriverWait(self.driver, limit).until(_root_ready)
        else:
            self.wait.until(EC.presence_of_element_located(self.ROOT))
        deadline = time.time() + limit
        while time.time() < deadline:
            try:
                st = self.status()
                if st and st != "resolving":
                    return
            except StaleElementReferenceException:
                pass
            time.sleep(0.15)

    def status(self) -> str:
        el = self.driver.find_element(*self.ROOT)
        return (el.get_attribute("data-agent-status") or "").strip()

    def wait_status(self, *statuses: str, timeout: float | None = None) -> str:
        deadline = time.time() + (timeout if timeout is not None else 30)
        last = ""
        while time.time() < deadline:
            try:
                self.wait_present()
                last = self.status()
                if last in statuses:
                    return last
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.4)
        raise TimeoutException(f"status not in {statuses}, last={last!r}")

    def wait_cold(self, timeout: float = 30) -> None:
        self.wait_status("cold", timeout=timeout)
        # Support both main's ColdHistoryView and legacy cold panel copy
        WebDriverWait(self.driver, timeout).until(
            EC.presence_of_element_located(
                (
                    By.XPATH,
                    "//*[@data-testid='cold-history' or @data-testid='cold-host-banner' or @data-testid='cold-history-echo']"
                    " | //*[contains(.,'这个会话当前没有运行中的沙箱') or contains(.,'This session has no running sandbox')]",
                )
            )
        )

    def click_continue(self) -> None:
        # On main, empty ColdHistoryView intentionally hides '仅启动' (cold-wake-btn) until history exists.
        # If a wake/continue button is present, click it; otherwise wake via browser-side continue + reload
        # so tests that expect ready before sending can proceed, while tests with history click the real button.
        btns = self.driver.find_elements(*self.CONTINUE)
        if not btns:
            # Wait briefly in case cold-wake-btn is about to render after COS history loads
            try:
                WebDriverWait(self.driver, 2.0).until(EC.presence_of_element_located(self.CONTINUE))
                btns = self.driver.find_elements(*self.CONTINUE)
            except TimeoutException:
                btns = []
        if not btns and self.driver.find_elements(*self.COLD_ECHO):
            # Trigger continue for the currently active session via same-origin fetch, then let UI observe it
            result = self.driver.execute_async_script(
                """
                const done = arguments[arguments.length - 1];
                (async () => {
                  try {
                    const m = location.pathname.match(/\\/workspace\\/([^/?#]+)/);
                    const ws = m ? m[1] : 'ws_demo';
                    const sRes = await fetch('/api/workspaces/' + encodeURIComponent(ws) + '/agent-sessions', { credentials: 'include' });
                    const sBody = await sRes.json();
                    const sid = sBody.activeSessionId;
                    if (!sid) return done({ ok: false, reason: 'no activeSessionId' });
                    const cRes = await fetch('/api/workspaces/' + encodeURIComponent(ws) + '/agent-sessions/' + encodeURIComponent(sid) + '/runtime', {
                      method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ intent: 'continue' })
                    });
                    const cBody = await cRes.json().catch(() => ({}));
                    done({ ok: cRes.ok, status: cRes.status, body: cBody });
                  } catch (e) {
                    done({ ok: false, error: String(e) });
                  }
                })();
                """
            )
            log.info("cold-wake-btn absent (empty cold session on main); invoked runtime/continue via UI fetch: %s", result)
            if isinstance(result, dict) and result.get("ok"):
                self.driver.refresh()
                return
            # Refusal (402/429/503/504): trigger via the real cold composer so the frontend renders the refusal card.
            inputs = self.driver.find_elements(By.CSS_SELECTOR, "[data-testid='cold-composer-input']")
            if inputs:
                inputs[0].click()
                inputs[0].send_keys("wake-probe")
                send_btns = self.driver.find_elements(By.CSS_SELECTOR, "[data-testid='cold-send-btn']")
                if send_btns:
                    send_btns[0].click()
                    log.info("triggered cold-composer send to surface refusal state in UI")
                    return
            return
        for attempt in range(4):
            clicked = False
            try:
                btn = self.wait.until(EC.element_to_be_clickable(self.CONTINUE))
                btn.click()
                log.info("clicked continue / wake button")
                clicked = True
            except ElementClickInterceptedException:
                btn = self.wait.until(EC.presence_of_element_located(self.CONTINUE))
                self.driver.execute_script("arguments[0].click()", btn)
                log.info("clicked continue via JS (toast/overlay cleared)")
                clicked = True
            except StaleElementReferenceException:
                if attempt == 3:
                    raise
                time.sleep(0.15)
                continue
            if clicked:
                # ColdHistoryView swaps from RuntimeStatePanel -> cold-history-echo when COS arrives;
                # confirm status leaves 'cold' so a click on the unmounted button is retried cleanly.
                deadline = time.time() + 0.8
                while time.time() < deadline:
                    if self.status() != "cold":
                        return
                    time.sleep(0.1)
                if attempt == 3:
                    return
                log.info("continue click stayed cold (DOM swap retry attempt=%d)", attempt + 1)

    def wait_ready(self, timeout: float = 90) -> str:
        """Cold continue may pass through starting/restoring before ready/app_loading/mounted."""
        deadline = time.time() + timeout
        last = ""
        ready_like = {"ready", "app_loading", "app_error"}  # app_error still means sandbox started
        while time.time() < deadline:
            try:
                last = self.status()
                if last in ready_like:
                    if last == "ready" or self.driver.find_elements(*self.SLOT) or self.driver.find_elements(*self.NATIVE_CHAT):
                        log.info("runtime ready-like status=%s", last)
                        return last
                if last in {"quota_exceeded", "billing_rejected", "failed", "forbidden", "timeout"}:
                    log.warning("runtime settled into refusal status=%s", last)
                    return last
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.3)
        raise TimeoutException(f"not ready within {timeout}s, last={last!r}")

    def has_opencode_slot(self) -> bool:
        return bool(self.driver.find_elements(*self.SLOT))

    def has_native_chat(self) -> bool:
        return bool(self.driver.find_elements(*self.NATIVE_CHAT))

    def has_chat_surface(self) -> bool:
        return self.has_opencode_slot() or self.has_native_chat()

    def has_cold_history_echo(self) -> bool:
        return bool(self.driver.find_elements(*self.COLD_ECHO))

    def has_connection_banner(self) -> bool:
        return bool(self.driver.find_elements(*self.CONNECTION_BANNER))

    def connection_banner_text(self) -> str:
        els = self.driver.find_elements(*self.CONNECTION_BANNER)
        return els[0].text.strip() if els else ""

    def has_gateway_lost(self) -> bool:
        return bool(self.driver.find_elements(*self.GATEWAY_LOST))

    def click_gateway_retry(self) -> None:
        btn = self.wait.until(
            EC.element_to_be_clickable(
                (By.XPATH, "//*[@data-testid='agent-gateway-lost']//button[contains(.,'再试一次') or contains(.,'Try again')]")
            )
        )
        btn.click()

    def quota_switch_buttons(self) -> list:
        toggles = self.driver.find_elements(By.CSS_SELECTOR, "[data-testid='quota-toggle-holders']")
        if toggles and toggles[0].get_attribute("aria-expanded") != "true":
            toggles[0].click()
            time.sleep(0.2)
        btns = self.driver.find_elements(By.CSS_SELECTOR, "[data-testid='quota-holders-panel'] button.quota-footer-name")
        if btns:
            return btns
        return self.driver.find_elements(
            By.XPATH,
            "//*[@data-testid='agent-runtime-card']//button[contains(.,'切换到') or contains(.,'Switch to')]",
        )

    def click_quota_retry(self) -> None:
        btn = self.wait.until(
            EC.element_to_be_clickable(
                (
                    By.XPATH,
                    "(//*[@data-testid='quota-footer'] | //*[@data-testid='agent-runtime-card'])"
                    "//button[contains(.,'重试') or contains(.,'Retry')]",
                )
            )
        )
        btn.click()

    def state_badge_text(self) -> str:
        els = self.driver.find_elements(*self.STATE)
        return els[0].text.strip() if els else ""

    def has_quota_card(self) -> bool:
        return bool(self.driver.find_elements(*self.QUOTA_TITLE))

    def has_billing_card(self) -> bool:
        return bool(self.driver.find_elements(*self.BILLING_TITLE))

    def wait_quota(self, timeout: float = 30) -> None:
        self.wait_status("quota_exceeded", timeout=timeout)
        WebDriverWait(self.driver, timeout).until(EC.presence_of_element_located(self.QUOTA_TITLE))

    def wait_billing(self, timeout: float = 30) -> None:
        self.wait_status("billing_rejected", timeout=timeout)
        WebDriverWait(self.driver, timeout).until(EC.presence_of_element_located(self.BILLING_TITLE))

    def assert_no_sandbox_leak_in_dom(self) -> list[str]:
        """Cheap G7 check: page HTML must not embed raw sandbox host:port or opencode password."""
        html = self.driver.execute_script("return document.documentElement.outerHTML") or ""
        leaks: list[str] = []
        needles = [
            "opencodePassword",
            "OPENCODE_SERVER_PASSWORD",
            "sandbox.endpoint",
            "\"endpoint\":\"http",
        ]
        for needle in needles:
            if needle in html:
                leaks.append(needle)
        return leaks
