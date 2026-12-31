"""Unified chat surface adapter supporting both native OpencodeChat and legacy ProbeApp."""

from __future__ import annotations

import logging
import time

from selenium.common.exceptions import (
    ElementClickInterceptedException,
    StaleElementReferenceException,
    TimeoutException,
)
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from lib.pages.probe_app import ProbeApp, Turn

log = logging.getLogger("accept.chat")


class ChatApp:
    """Page object for the chat surface (`[data-testid='opencode-chat']`, `[data-testid='cold-history-echo']`, or `[data-probe='root']`)."""

    NATIVE_ROOT = (By.CSS_SELECTOR, "[data-testid='opencode-chat']")
    COLD_ECHO_ROOT = (By.CSS_SELECTOR, "[data-testid='cold-history'], [data-testid='cold-history-echo']")
    PROBE_ROOT = (By.CSS_SELECTOR, "[data-probe='root']")
    OC_MESSAGE = (By.CSS_SELECTOR, "[data-testid='oc-message'], .oc-chat-row-user, .oc-chat-row-assistant")
    OC_USER = (By.CSS_SELECTOR, "[data-testid='oc-message'][data-role='user'], .oc-chat-row-user")
    OC_ASSISTANT = (By.CSS_SELECTOR, "[data-testid='oc-message'][data-role='assistant'], .oc-chat-row-assistant")
    OC_TOOL_STEP = (By.CSS_SELECTOR, "[data-testid='oc-tool-step'], .oc-chat-step")
    OC_ARTIFACT = (By.CSS_SELECTOR, "[data-testid='oc-artifact-card'], .oc-chat-artifact")
    OC_INPUT = (By.CSS_SELECTOR, "[data-testid='oc-composer-input'], [data-testid='opencode-chat'] textarea, [data-testid='cold-composer-input']")
    OC_SEND = (By.CSS_SELECTOR, "[data-testid='oc-send-btn'], [data-testid='opencode-chat'] button.oc-chat-send:not(.oc-chat-stop), [data-testid='cold-send-btn']")
    OC_STOP = (By.CSS_SELECTOR, "[data-testid='oc-stop-btn'], [data-testid='opencode-chat'] button.oc-chat-stop")
    OC_STEER_CONFIRM = (By.CSS_SELECTOR, "[data-testid='oc-steer-confirm']")
    OC_STEER_CANCEL = (By.CSS_SELECTOR, "[data-testid='oc-steer-cancel'], [data-testid='oc-steer-confirm'] button.ghost:not([data-testid='oc-steer-queue'])")
    OC_STEER_SUBMIT = (By.CSS_SELECTOR, "[data-testid='oc-steer-submit']")
    OC_NOTICE = (By.CSS_SELECTOR, "[data-testid='oc-chat-notice'], .oc-chat-notice, .oc-chat-error")

    def __init__(self, driver: WebDriver, timeout: float = 60) -> None:
        self.driver = driver
        self.timeout = timeout

    def is_native(self) -> bool:
        return bool(self.driver.find_elements(*self.NATIVE_ROOT))

    def is_probe(self) -> bool:
        return bool(self.driver.find_elements(*self.PROBE_ROOT))

    def wait_mounted(self, timeout: float | None = None) -> str:
        """Wait until either native OpencodeChat or ProbeApp mounts and is ready."""
        limit = timeout or self.timeout

        def _mounted(drv: WebDriver):
            if drv.find_elements(*self.NATIVE_ROOT):
                return "native"
            probes = drv.find_elements(*self.PROBE_ROOT)
            if probes and probes[0].get_attribute("data-stream") == "open":
                return "probe"
            return False

        kind = WebDriverWait(self.driver, limit).until(_mounted)
        return str(kind)

    def wait_cold_echo(self, timeout: float = 20) -> None:
        WebDriverWait(self.driver, timeout).until(EC.presence_of_element_located(self.COLD_ECHO_ROOT))
        # On main, ColdHistoryView mounts immediately with chat-loading-ellipsis while COS detail loads.
        WebDriverWait(self.driver, timeout).until(
            lambda d: not d.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']")
        )

    def is_streaming(self) -> bool:
        roots = self.driver.find_elements(*self.NATIVE_ROOT)
        if not roots:
            return False
        if (roots[0].get_attribute("data-streaming") or "") == "true":
            return True
        return bool(self.driver.find_elements(*self.OC_STOP))

    def is_turn_active(self) -> bool:
        roots = self.driver.find_elements(*self.NATIVE_ROOT)
        if not roots:
            return False
        if (roots[0].get_attribute("data-turn-active") or "") == "true":
            return True
        return bool(self.driver.find_elements(*self.OC_STOP))

    def user_bubbles(self) -> list[str]:
        if self.driver.find_elements(*self.PROBE_ROOT):
            return ProbeApp(self.driver, self.timeout).bubbles("user")
        for attempt in range(4):
            try:
                out: list[str] = []
                for el in self.driver.find_elements(*self.OC_USER):
                    asks = el.find_elements(By.CSS_SELECTOR, ".oc-chat-ask")
                    out.append((asks[0].text if asks else el.text).strip())
                return out
            except StaleElementReferenceException:
                if attempt == 3:
                    raise
                time.sleep(0.1)
        return []

    def assistant_bubbles(self) -> list[str]:
        if self.driver.find_elements(*self.PROBE_ROOT):
            return ProbeApp(self.driver, self.timeout).bubbles("assistant")
        for attempt in range(4):
            try:
                out: list[str] = []
                for el in self.driver.find_elements(*self.OC_ASSISTANT):
                    proses = el.find_elements(By.CSS_SELECTOR, ".oc-chat-prose")
                    if proses:
                        out.append("\n".join(p.text for p in proses).strip())
                    else:
                        out.append(el.text.strip())
                return out
            except StaleElementReferenceException:
                if attempt == 3:
                    raise
                time.sleep(0.1)
        return []

    def all_messages_in_order(self) -> list[tuple[str, str]]:
        if self.driver.find_elements(*self.PROBE_ROOT):
            els = self.driver.find_elements(By.CSS_SELECTOR, "[data-probe='message']")
            return [(e.get_attribute("data-role") or "", e.text.strip()) for e in els]
        for attempt in range(4):
            try:
                rows: list[tuple[str, str]] = []
                for el in self.driver.find_elements(*self.OC_MESSAGE):
                    cls = el.get_attribute("class") or ""
                    role = el.get_attribute("data-role") or ("user" if "oc-chat-row-user" in cls else "assistant")
                    if role == "user":
                        asks = el.find_elements(By.CSS_SELECTOR, ".oc-chat-ask")
                        rows.append(("user", (asks[0].text if asks else el.text).strip()))
                    else:
                        proses = el.find_elements(By.CSS_SELECTOR, ".oc-chat-prose")
                        txt = "\n".join(p.text for p in proses).strip() if proses else el.text.strip()
                        rows.append((role, txt))
                return rows
            except StaleElementReferenceException:
                if attempt == 3:
                    raise
                time.sleep(0.1)
        return []

    def tool_steps(self) -> list[str]:
        if self.driver.find_elements(*self.PROBE_ROOT):
            return ProbeApp(self.driver, self.timeout).bubbles("tool")
        return [
            (e.text or e.get_attribute("textContent") or "").strip()
            for e in self.driver.find_elements(*self.OC_TOOL_STEP)
        ]

    def artifact_cards(self) -> list[str]:
        return [e.text.strip() for e in self.driver.find_elements(*self.OC_ARTIFACT)]

    def wait_messages_loaded(self, at_least_user: int = 0, timeout: float = 15) -> None:
        WebDriverWait(self.driver, timeout).until(lambda d: len(self.user_bubbles()) >= at_least_user)

    def type_prompt(self, text: str) -> None:
        box = WebDriverWait(self.driver, self.timeout).until(EC.element_to_be_clickable(self.OC_INPUT))
        box.click()
        box.send_keys(Keys.CONTROL, "a")
        box.send_keys(Keys.BACKSPACE)
        box.send_keys(text)

    def clear_input(self) -> None:
        boxes = self.driver.find_elements(*self.OC_INPUT)
        if boxes:
            boxes[0].click()
            boxes[0].send_keys(Keys.CONTROL, "a")
            boxes[0].send_keys(Keys.BACKSPACE)

    def send_prompt(self, text: str) -> None:
        if self.driver.find_elements(*self.PROBE_ROOT):
            raise RuntimeError("Use ProbeApp.run for probe surface")
        self.type_prompt(text)
        btn = WebDriverWait(self.driver, 10).until(EC.element_to_be_clickable(self.OC_SEND))
        try:
            btn.click()
        except ElementClickInterceptedException:
            self.driver.execute_script("arguments[0].click()", btn)

    def wait_turn_settled(
        self,
        *,
        min_users: int | None = None,
        min_assistants: int | None = None,
        timeout: float = 90,
    ) -> str:
        deadline = time.time() + timeout
        saw_stream = False
        while time.time() < deadline:
            try:
                if self.is_streaming() or self.is_turn_active():
                    saw_stream = True
                users = self.user_bubbles()
                assistants = self.driver.find_elements(*self.OC_ASSISTANT)
                user_ok = min_users is None or len(users) >= min_users
                asst_ok = min_assistants is None or len(assistants) >= min_assistants
                settled_attr = assistants[-1].get_attribute("data-settled") if assistants else None
                has_typing = bool(assistants[-1].find_elements(By.CSS_SELECTOR, ".oc-chat-typing")) if assistants else False
                last_text = self.assistant_bubbles()[-1] if assistants else ""
                settled_ok = bool(assistants) and (
                    settled_attr == "true"
                    if settled_attr is not None
                    else (not self.is_streaming() and not has_typing and bool(last_text))
                )
                if user_ok and asst_ok and settled_ok and not self.is_streaming():
                    return self.assistant_bubbles()[-1]
            except StaleElementReferenceException:
                pass
            time.sleep(0.15)
        raise TimeoutException(
            f"turn did not settle within {timeout}s (saw_stream={saw_stream}, streaming={self.is_streaming()}, "
            f"users={len(self.user_bubbles())}, assistants={len(self.driver.find_elements(*self.OC_ASSISTANT))})"
        )

    def send_and_wait(self, text: str, *, allow: bool = True, timeout: float = 90) -> Turn:
        if self.driver.find_elements(*self.PROBE_ROOT):
            return ProbeApp(self.driver, self.timeout).run(text, allow=allow, timeout=timeout)
        before_u = len(self.user_bubbles())
        before_a = len(self.assistant_bubbles())
        before_t = len(self.tool_steps())
        started = time.monotonic()
        self.send_prompt(text)
        reply = self.wait_turn_settled(
            min_users=before_u + 1,
            min_assistants=before_a + 1,
            timeout=timeout,
        )
        return Turn(
            assistant=reply,
            tools=self.tool_steps()[before_t:],
            last_end="session.execution.succeeded",
            ms=(time.monotonic() - started) * 1000,
        )

    def wait_streaming(self, timeout: float = 15) -> None:
        WebDriverWait(self.driver, timeout).until(lambda d: self.is_streaming())

    def stop_generation(self, timeout: float = 20) -> None:
        self.clear_input()
        stop_btn = WebDriverWait(self.driver, timeout).until(EC.element_to_be_clickable(self.OC_STOP))
        try:
            stop_btn.click()
        except ElementClickInterceptedException:
            self.driver.execute_script("arguments[0].click()", stop_btn)
        WebDriverWait(self.driver, timeout).until(lambda d: not self.is_streaming())

    def has_steer_confirm(self) -> bool:
        return bool(self.driver.find_elements(*self.OC_STEER_CONFIRM))

    def steer_confirm_text(self) -> str:
        els = self.driver.find_elements(*self.OC_STEER_CONFIRM)
        return els[0].text.strip() if els else ""

    def trigger_steer_dialog(self, text: str, timeout: float = 15) -> str:
        self.send_prompt(text)
        dlg = WebDriverWait(self.driver, timeout).until(EC.visibility_of_element_located(self.OC_STEER_CONFIRM))
        return dlg.text.strip()

    def cancel_steer(self, timeout: float = 10) -> None:
        btn = WebDriverWait(self.driver, timeout).until(EC.element_to_be_clickable(self.OC_STEER_CANCEL))
        btn.click()
        WebDriverWait(self.driver, timeout).until(lambda d: not self.has_steer_confirm())

    def confirm_steer(self, timeout: float = 10) -> None:
        btn = WebDriverWait(self.driver, timeout).until(EC.element_to_be_clickable(self.OC_STEER_SUBMIT))
        btn.click()
        WebDriverWait(self.driver, timeout).until(lambda d: not self.has_steer_confirm())
