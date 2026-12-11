"""Agent runtime surface: cold panel, continue, quota/billing cards, OpenCode slot."""

from __future__ import annotations

import logging
import time

from selenium.common.exceptions import TimeoutException
from selenium.webdriver.common.by import By
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

log = logging.getLogger("accept.runtime")


class RuntimePage:
    ROOT = (By.CSS_SELECTOR, "[data-testid='agent-runtime']")
    CONTINUE = (By.XPATH, "//button[contains(.,'启动沙箱并继续对话') or contains(.,'Start the sandbox and continue')]")
    QUOTA_TITLE = (By.XPATH, "//*[contains(.,'已达到并发上限') or contains(.,'Concurrency limit reached')]")
    # Either Billing card: an empty balance, or a billing account an administrator suspended.
    BILLING_TITLE = (By.XPATH, "//*[contains(.,'算力余额不足') or contains(.,'insufficient compute balance')"
                               " or contains(.,'计费账户已停用') or contains(.,'billing account is suspended')]")
    SLOT = (By.CSS_SELECTOR, "#opencode-slot, [data-testid='opencode-slot']")
    STATE = (By.CSS_SELECTOR, "[data-testid='agent-runtime-state']")

    def __init__(self, driver: WebDriver, timeout: float = 30) -> None:
        self.driver = driver
        self.wait = WebDriverWait(driver, timeout)

    def wait_present(self) -> None:
        self.wait.until(EC.presence_of_element_located(self.ROOT))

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
        btn = self.wait.until(EC.element_to_be_clickable(self.CONTINUE))
        btn.click()
        log.info("clicked continue (启动沙箱并继续对话)")

    def wait_ready(self, timeout: float = 90) -> str:
        """Cold continue may pass through starting/restoring before ready/app_loading/mounted."""
        deadline = time.time() + timeout
        last = ""
        ready_like = {"ready", "app_loading", "app_error"}  # app_error still means sandbox started
        while time.time() < deadline:
            try:
                last = self.status()
                if last in ready_like:
                    # Prefer seeing the slot when App is available.
                    if last == "ready" or self.driver.find_elements(*self.SLOT):
                        log.info("runtime ready-like status=%s", last)
                        return last
                if last in {"quota_exceeded", "billing_rejected", "failed", "forbidden", "timeout"}:
                    log.warning("runtime settled into refusal status=%s", last)
                    return last
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.5)
        raise TimeoutException(f"not ready within {timeout}s, last={last!r}")

    def has_opencode_slot(self) -> bool:
        return bool(self.driver.find_elements(*self.SLOT))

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
