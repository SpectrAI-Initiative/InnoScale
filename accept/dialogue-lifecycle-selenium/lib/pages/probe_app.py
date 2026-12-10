"""The App mounted in #opencode-slot once a session is ready.

Until the official OpenCode App build is delivered, the slot runs the
repository's probe App (apps/api/src/smoke/probe-app). It talks to the
runtime only through the Gateway, streams events into bubbles and asks before
shell commands. Everything a test reads carries a data-probe attribute.
"""

from __future__ import annotations

import time
from dataclasses import dataclass, field

from selenium.webdriver.common.by import By
from selenium.webdriver.remote.webdriver import WebDriver
from selenium.webdriver.support.ui import WebDriverWait


def _q(name: str) -> tuple[str, str]:
    return (By.CSS_SELECTOR, f"[data-probe='{name}']")


@dataclass
class Turn:
    """What one prompt did, as the page showed it."""

    permission: str = ""
    lengths: list[int] = field(default_factory=list)  # assistant text length, sampled while it streamed
    assistant: str = ""
    tools: list[str] = field(default_factory=list)
    last_end: str = ""
    ms: float = 0.0

    @property
    def streamed(self) -> bool:
        """Text arrived in several pieces, not in one block at the end."""
        grown = [n for n in self.lengths if n > 0]
        return len(set(grown)) >= 3


class ProbeApp:
    def __init__(self, driver: WebDriver, timeout: float = 60) -> None:
        self.driver = driver
        self.timeout = timeout

    def _root(self):
        return self.driver.find_element(*_q("root"))

    def wait_mounted(self, timeout: float | None = None) -> None:
        """The App is in the slot and its event stream is open."""
        WebDriverWait(self.driver, timeout or self.timeout).until(
            lambda d: d.find_elements(*_q("root")) and d.find_element(*_q("root")).get_attribute("data-stream") == "open"
        )

    def ends(self) -> int:
        return int(self._root().get_attribute("data-ends") or 0)

    def bubbles(self, role: str) -> list[str]:
        return [e.text for e in self.driver.find_elements(By.CSS_SELECTOR, f"[data-probe='message'][data-role='{role}']")]

    def run(self, text: str, *, allow: bool = True, timeout: float = 180) -> Turn:
        """Send one prompt from the composer and follow it to the end of the turn."""
        turn = Turn()
        before_ends = self.ends()
        before_assistant = len(self.bubbles("assistant"))
        before_tools = len(self.bubbles("tool"))
        box = self.driver.find_element(*_q("input"))
        box.clear()
        box.send_keys(text)
        started = time.monotonic()
        self.driver.find_element(*_q("send")).click()
        deadline = started + timeout
        while time.monotonic() < deadline:
            bar = self.driver.find_elements(*_q("permission"))
            if bar and bar[0].is_displayed() and self.driver.find_elements(*_q("allow" if allow else "reject")):
                turn.permission = turn.permission or bar[0].text
                self.driver.find_element(*_q("allow" if allow else "reject")).click()
            texts = self.bubbles("assistant")[before_assistant:]
            turn.lengths.append(sum(len(t) for t in texts))
            if self.ends() > before_ends:
                break
            time.sleep(0.1)
        turn.ms = (time.monotonic() - started) * 1000
        turn.last_end = self._root().get_attribute("data-last-end") or ""
        turn.assistant = "\n".join(self.bubbles("assistant")[before_assistant:])
        turn.tools = self.bubbles("tool")[before_tools:]
        return turn


def shell_outputs(api, product_session_id: str, opencode_session_id: str, limit: int = 30) -> list[tuple[str, str]]:
    """(command, output) of every shell tool call in the session, oldest first, from the runtime's history."""
    from tests.test_20_gates import gateway

    got = gateway(api, "GET", f"/api/opencode/api/session/{opencode_session_id}/message?order=desc&limit={limit}", product_session_id)
    assert got["status"] == 200, got["text"][:300]
    out = []
    for message in reversed((got["body"] or {}).get("data") or []):
        for part in message.get("content") or []:
            if part.get("type") == "tool" and part.get("name") == "shell":
                state = part.get("state") or {}
                text = "".join(c.get("text", "") for c in state.get("content") or [] if not c.get("text", "").startswith("\n[budget]"))
                out.append(((state.get("input") or {}).get("command", ""), text))
    return out


def stream_timing(api, product_session_id: str, opencode_session_id: str) -> list[dict]:
    """Server-side times of each assistant message: first token before completion means it streamed."""
    from tests.test_20_gates import gateway

    got = gateway(api, "GET", f"/api/opencode/api/session/{opencode_session_id}/message?order=desc&limit=10", product_session_id)
    return [m.get("time") or {} for m in (got["body"] or {}).get("data") or [] if m.get("type") == "assistant"]
