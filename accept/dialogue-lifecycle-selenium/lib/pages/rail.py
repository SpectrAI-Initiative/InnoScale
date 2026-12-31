"""Left rail: Agent sessions create / select / delete."""

from __future__ import annotations

import logging
import time

from selenium.common.exceptions import (
    ElementClickInterceptedException,
    StaleElementReferenceException,
    TimeoutException,
    UnexpectedAlertPresentException,
)
from selenium.webdriver.common.by import By
from selenium.webdriver.common.alert import Alert
from selenium.webdriver.common.keys import Keys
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

    def active_agent_session_index(self) -> int | None:
        for i, item in enumerate(self.agent_session_items()):
            if "cur" in (item.get_attribute("class") or ""):
                return i
        return None

    def _open_session_menu_and_click(self, index: int, xpath: str) -> None:
        for attempt in range(4):
            try:
                items = self.agent_session_items()
                if index < 0 or index >= len(items):
                    raise IndexError(f"session index {index} out of range ({len(items)})")
                more = items[index].find_element(By.CSS_SELECTOR, "button.p21-more")
                self.driver.execute_script("arguments[0].click()", more)
                menu_btn = self.wait.until(EC.element_to_be_clickable((By.XPATH, xpath)))
                menu_btn.click()
                return
            except ElementClickInterceptedException:
                menu_btn = self.wait.until(EC.presence_of_element_located((By.XPATH, xpath)))
                self.driver.execute_script("arguments[0].click()", menu_btn)
                return
            except StaleElementReferenceException:
                if attempt == 3:
                    raise
                time.sleep(0.2)

    def rename_agent_session_by_index(self, index: int, new_name: str, confirm: bool = True) -> None:
        self._open_session_menu_and_click(
            index,
            "//div[contains(@class,'p21-menu')]//button[contains(.,'重命名') or contains(.,'Rename')]",
        )
        dialog = self.wait.until(EC.presence_of_element_located((By.CSS_SELECTOR, "[role='dialog']")))
        inp = dialog.find_element(By.CSS_SELECTOR, "input")
        inp.click()
        inp.send_keys(Keys.CONTROL, "a")
        inp.send_keys(Keys.BACKSPACE)
        inp.send_keys(new_name)
        self._click_dialog_button(dialog, accept=confirm)
        if confirm:
            WebDriverWait(self.driver, 20).until(lambda d: new_name in self.agent_session_names())
        log.info("renamed session index=%s to %r", index, new_name)

    def delete_agent_session_by_index(self, index: int, confirm: bool = True) -> None:
        before = self.agent_session_count()
        self._open_session_menu_and_click(
            index,
            "//div[contains(@class,'p21-menu')]//button[contains(.,'删除任务')]",
        )
        self._handle_confirm(confirm)
        if confirm:
            WebDriverWait(self.driver, 30).until(lambda d: self.agent_session_count() < before)
        log.info("deleted session index=%s; count %s → %s", index, before, self.agent_session_count())

    def _click_dialog_button(self, dialog, accept: bool) -> None:
        buttons = dialog.find_elements(By.CSS_SELECTOR, "button")
        if not buttons:
            return
        if accept:
            for btn in buttons:
                txt = (btn.text or "").strip()
                if any(word in txt for word in ("确认", "删除", "Confirm", "Delete")):
                    btn.click()
                    return
            buttons[-1].click()
        else:
            for btn in buttons:
                txt = (btn.text or "").strip()
                if any(word in txt for word in ("取消", "Cancel")):
                    btn.click()
                    return
            buttons[0].click()

    def _handle_confirm(self, accept: bool) -> None:
        # 1. Check React ConfirmDialog ([role='dialog']) first, then native window.confirm.
        deadline = time.time() + 5
        while time.time() < deadline:
            dialogs = self.driver.find_elements(By.CSS_SELECTOR, "[role='dialog']")
            if dialogs:
                self._click_dialog_button(dialogs[0], accept)
                return
            try:
                alert = self.driver.switch_to.alert
                if accept:
                    alert.accept()
                else:
                    alert.dismiss()
                return
            except Exception:  # noqa: BLE001
                pass
            time.sleep(0.1)

    def ensure_at_least_n_sessions(self, n: int) -> None:
        try:
            self.wait_agent_sessions(1, timeout=5)
        except TimeoutException:
            pass
        while self.agent_session_count() < n:
            self.create_agent_session()
            time.sleep(0.4)
