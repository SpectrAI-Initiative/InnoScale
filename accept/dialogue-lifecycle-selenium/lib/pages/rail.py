"""Left rail: Agent sessions create / select / delete."""

from __future__ import annotations

import logging
import time

from selenium.common.exceptions import TimeoutException, UnexpectedAlertPresentException
from selenium.webdriver.common.by import By
from selenium.webdriver.common.alert import Alert
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

log = logging.getLogger("accept.rail")


class RailPage:
    def __init__(self, driver: WebDriver, timeout: float = 30) -> None:
        self.driver = driver
        self.wait = WebDriverWait(driver, timeout)

    def wait_ready(self) -> None:
        self.wait.until(EC.presence_of_element_located((By.CSS_SELECTOR, "aside.rail")))
        self.wait.until(
            EC.presence_of_element_located(
                (By.CSS_SELECTOR, "button[aria-label='新建对话任务'], .rail-section-add")
            )
        )

    def agent_session_items(self) -> list:
        # Agent section is the first .rail-section (Deep Research has .rail-section-dr)
        return self.driver.find_elements(
            By.CSS_SELECTOR,
            ".rail-section:not(.rail-section-dr) .pspace-list .p21-t",
        )

    def agent_session_names(self) -> list[str]:
        names = []
        for item in self.agent_session_items():
            try:
                names.append(item.find_element(By.CSS_SELECTOR, ".p21-tn").text.strip())
            except Exception:  # noqa: BLE001
                names.append("")
        return names

    def agent_session_count(self) -> int:
        return len(self.agent_session_items())

    def wait_agent_sessions(self, at_least: int = 1, timeout: float = 20) -> int:
        """The rail lists sessions only after the workspace's list request returns (hydration)."""
        WebDriverWait(self.driver, timeout).until(lambda d: self.agent_session_count() >= at_least)
        return self.agent_session_count()

    def create_agent_session(self) -> None:
        before = self.agent_session_count()
        btn = self.wait.until(
            EC.element_to_be_clickable((By.CSS_SELECTOR, "button[aria-label='新建对话任务']"))
        )
        btn.click()
        WebDriverWait(self.driver, 20).until(lambda d: self.agent_session_count() > before)
        log.info("created agent session; count %s → %s", before, self.agent_session_count())

    def select_agent_session_by_index(self, index: int) -> None:
        items = self.agent_session_items()
        if index < 0 or index >= len(items):
            raise IndexError(f"session index {index} out of range ({len(items)})")
        items[index].click()
        time.sleep(0.3)

    def select_agent_session_by_name(self, name: str) -> bool:
        # Last match: a rerun can leave an older row with the same label, and
        # clicking the first one shows that row's ready panel while the new
        # session stays cold.
        matched = []
        for item in self.agent_session_items():
            label = item.find_element(By.CSS_SELECTOR, ".p21-tn").text.strip()
            if label == name or (name and label.startswith(name[:24])):
                matched.append(item)
        if not matched:
            raise LookupError(f"session named {name!r} not in rail")
        matched[-1].click()
        time.sleep(0.4)
        # U18: quota full and the open turn is still reasoning. Declining keeps
        # that turn running. Returning False means the rail did not switch.
        blocked = self.decline_running_switch_dialog()
        self.last_switch_block = blocked
        return blocked is None

    def decline_running_switch_dialog(self) -> str | None:
        """If U18's confirm is open, click 取消 and return its text."""
        dialogs = self.driver.find_elements(By.CSS_SELECTOR, "[role='dialog']")
        for dialog in dialogs:
            text = (dialog.text or "").strip()
            if "切换会中断" not in text and "Switching stops" not in text:
                continue
            buttons = dialog.find_elements(By.CSS_SELECTOR, "button")
            for button in buttons:
                label = (button.text or "").strip()
                if label in {"取消", "Cancel"}:
                    button.click()
                    time.sleep(0.3)
                    return text
        return None

    def active_agent_session_name(self) -> str | None:
        cur = self.driver.find_elements(
            By.CSS_SELECTOR,
            ".rail-section:not(.rail-section-dr) .pspace-list .p21-t.cur .p21-tn",
        )
        return cur[0].text.strip() if cur else None

    def delete_agent_session_by_index(self, index: int, confirm: bool = True) -> None:
        items = self.agent_session_items()
        if index < 0 or index >= len(items):
            raise IndexError(f"session index {index} out of range ({len(items)})")
        item = items[index]
        more = item.find_element(By.CSS_SELECTOR, "button.p21-more")
        more.click()
        delete_btn = self.wait.until(
            EC.element_to_be_clickable(
                (By.XPATH, "//div[contains(@class,'p21-menu')]//button[contains(.,'删除任务')]")
            )
        )
        before = self.agent_session_count()
        delete_btn.click()
        self._handle_confirm(confirm)
        if confirm:
            WebDriverWait(self.driver, 30).until(lambda d: self.agent_session_count() < before)
        log.info("deleted session index=%s; count %s → %s", index, before, self.agent_session_count())

    def _handle_confirm(self, accept: bool) -> None:
        try:
            WebDriverWait(self.driver, 5).until(EC.alert_is_present())
            alert = Alert(self.driver)
            if accept:
                alert.accept()
            else:
                alert.dismiss()
        except TimeoutException:
            # Some builds may replace window.confirm; ignore if none.
            pass
        except UnexpectedAlertPresentException:
            alert = Alert(self.driver)
            if accept:
                alert.accept()
            else:
                alert.dismiss()

    def ensure_at_least_n_sessions(self, n: int) -> None:
        while self.agent_session_count() < n:
            self.create_agent_session()
            time.sleep(0.4)
