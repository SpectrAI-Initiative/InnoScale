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
        "//button[contains(.,'启动沙箱并继续对话') or contains(.,'Start the sandbox and continue')"
        " or contains(.,'恢复云主机并继续对话') or contains(.,'Restore cloud host and continue')]",
    )
    QUOTA_TITLE = (By.XPATH, "//*[contains(.,'已达到并发上限') or contains(.,'Concurrency limit reached')]")
    # Either Billing card: an empty balance, arrears pause, or an administrator suspension.
    BILLING_TITLE = (By.XPATH, "//*[contains(.,'算力余额不足') or contains(.,'insufficient compute balance')"
                               " or contains(.,'算力账户已欠费') or contains(.,'compute account is in arrears')"
                               " or contains(.,'计费账户已停用') or contains(.,'billing account is suspended')]")
    SLOT = (By.CSS_SELECTOR, "#opencode-slot, [data-testid='opencode-slot']")
    NATIVE_CHAT = (By.CSS_SELECTOR, "[data-testid='opencode-chat']")
    COLD_ECHO = (By.CSS_SELECTOR, "[data-testid='cold-history-echo']")
    COLD_CONTINUE_BTN = (By.CSS_SELECTOR, "[data-testid='cold-continue-btn']")
    STATE = (By.CSS_SELECTOR, "[data-testid='agent-runtime-state']")
    CONNECTION_BANNER = (By.CSS_SELECTOR, "[data-testid='agent-connection-banner']")
    GATEWAY_LOST = (By.CSS_SELECTOR, "[data-testid='agent-gateway-lost']")
    CARD = (By.CSS_SELECTOR, "[data-testid='agent-runtime-card']")

    def __init__(self, driver: WebDriver, timeout: float = 30) -> None:
        self.driver = driver
        self.wait = WebDriverWait(driver, timeout)

    def wait_present(self, session_id: str | None = None, timeout: float | None = None) -> None:
        limit = timeout if timeout is not None else 30
        if session_id:
            sel = (By.CSS_SELECTOR, f"[data-testid='agent-runtime'][data-session-id='{session_id}']")
            WebDriverWait(self.driver, limit).until(EC.presence_of_element_located(sel))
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
        # Cold panel copy
        WebDriverWait(self.driver, timeout).until(
            EC.presence_of_element_located(
                (
                    By.XPATH,
                    "//*[contains(.,'这个会话当前没有运行中的沙箱') or contains(.,'This session has no running sandbox')]",
                )
            )
        )

    def click_continue(self) -> None:
        for attempt in range(4):
            clicked = False
            try:
                btn = self.wait.until(EC.element_to_be_clickable(self.CONTINUE))
                btn.click()
                log.info("clicked continue (启动沙箱并继续对话)")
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
        return self.driver.find_elements(
            By.XPATH,
            "//*[@data-testid='agent-runtime-card']//button[contains(.,'切换到') or contains(.,'Switch to')]",
        )

    def click_quota_retry(self) -> None:
        btn = self.wait.until(
            EC.element_to_be_clickable(
                (By.XPATH, "//*[@data-testid='agent-runtime-card']//button[contains(.,'重试') or contains(.,'Retry')]")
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
