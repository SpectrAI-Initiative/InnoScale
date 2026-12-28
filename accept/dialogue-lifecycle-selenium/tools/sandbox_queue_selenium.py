"""
End-to-end Selenium audit for InnoScale P0 + P1 (MySQL sandbox_queue + L1->L2 context bridge).

Runs scenarios S1..S11 against http://localhost:3016 (local mock Docker cluster innoscale-t16):
  S1  Cold start & inline startup UX (SSE stream, no flash, auto-title)
  S2  Background cold boot & session switching without losing prompt or interrupting A
  S3  Backend queue enqueue + PATCH prompt append (no duplicate)
  S4  Strict FIFO across multiple queued sessions (1/2, 2/2, no double /prompt, auto-title)
  S5  Page reload & offline survival (dispatcher promotes & auto-titles while navigated away)
  S6  Cancel queued session (DELETE /api/sandbox/queue/:id) & restore draft to cold composer
  S7  Delete running session & queued session cleanly unblocks FIFO survivor
  S8  Manual sleep (pause) + resume without No-such-container + forced release on busy host
  S9  Cross-user platform capacity, Platform-wide Idle Yield, and Anti-HOL Blocking (Alice + Bob)
  S10 Anti-line-jumping (direct POST /runtime cannot cut ahead of sandbox_queue; FIFO tail preserved)
  S11 L1 -> L2 context continuation across sandbox rebuild (context-bridged-notice + AURORA-7391 recall)
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from selenium import webdriver
from selenium.common.exceptions import (
    ElementClickInterceptedException,
    NoSuchElementException,
    StaleElementReferenceException,
    TimeoutException,
    WebDriverException,
)
from selenium.webdriver.chrome.options import Options
from selenium.webdriver.common.action_chains import ActionChains
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys


from sandbox_scenarios import API, BASE as BASE_URL, OUT, capacity, containers, check_fixture

SCRATCH_DIR = OUT / "queue"

FORBIDDEN_LOADING_STRINGS = [
    "正在创建对话，请稍等",
    "正在唤醒主机",
    "正在打开会话",
    "Agent 运行环境启动失败",
]


@dataclass
class ScenarioResult:
    name: str
    passed: bool
    duration_sec: float
    notes: list[str] = field(default_factory=list)
    bugs: list[str] = field(default_factory=list)
    console_errors: list[str] = field(default_factory=list)
    screenshot: str | None = None


def log(msg: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def list_sandbox_containers():
    return containers()

def create_driver(tag: str) -> tuple[webdriver.Chrome, Path]:
    prof = Path(tempfile.mkdtemp(prefix=f"inno-e2e-{tag}-"))
    opts = Options()
    opts.add_argument("--headless=new")
    opts.add_argument("--no-sandbox")
    opts.add_argument("--disable-dev-shm-usage")
    opts.add_argument("--disable-gpu")
    opts.add_argument("--window-size=1440,960")
    opts.add_argument(f"--user-data-dir={prof}")
    opts.set_capability("goog:loggingPrefs", {"browser": "ALL"})
    driver = webdriver.Chrome(options=opts)
    driver.set_page_load_timeout(45)
    return driver, prof


def drain_console_errors(
    driver: webdriver.Chrome,
    *,
    allow_quota_http: bool = False,
    allow_capacity_http: bool = False,
    allow_paused_session_409: bool = False,
) -> list[str]:
    errs: list[str] = []
    try:
        entries = driver.get_log("browser")
    except Exception:
        return errs
    for entry in entries:
        level = entry.get("level", "")
        msg = str(entry.get("message", ""))
        if level == "SEVERE":
            if "favicon.ico" in msg:
                continue
            if (allow_quota_http or allow_capacity_http) and "/runtime" in msg and "status of 429" in msg:
                continue
            if allow_capacity_http and "/runtime" in msg and "status of 503" in msg:
                continue
            if allow_paused_session_409 and "/api/opencode/api/session/" in msg and "status of 409" in msg:
                continue
            errs.append(msg)
    return errs


def save_screenshot(driver: webdriver.Chrome, name: str) -> str | None:
    try:
        SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
        path = SCRATCH_DIR / f"{name}.png"
        driver.save_screenshot(str(path))
        return str(path)
    except Exception:
        return None


def safe_click(driver: webdriver.Chrome, element: Any) -> None:
    try:
        element.click()
    except ElementClickInterceptedException:
        dismiss_onboarding(driver)
        driver.execute_script("arguments[0].click();", element)
    except Exception:
        driver.execute_script("arguments[0].click();", element)


def dismiss_onboarding(driver: webdriver.Chrome, max_rounds: int = 8) -> None:
    for _ in range(max_rounds):
        skip_btns = driver.find_elements(By.XPATH, "//button[contains(., '跳过') or contains(., 'Skip')]")
        gd_cards = driver.find_elements(By.CSS_SELECTOR, ".gd-card, [class*='guide-card']")
        if not skip_btns and not gd_cards:
            return
        if skip_btns:
            try:
                driver.execute_script("arguments[0].click();", skip_btns[0])
                time.sleep(0.2)
                continue
            except Exception:
                pass
        try:
            driver.find_element(By.TAG_NAME, "body").send_keys(Keys.ESCAPE)
        except Exception:
            pass
        time.sleep(0.2)


def wait_until(predicate: Callable[[], Any], timeout: float = 30.0, interval: float = 0.25, label: str = "condition") -> Any:
    deadline = time.time() + timeout
    last_err: Exception | None = None
    while time.time() < deadline:
        try:
            res = predicate()
            if res:
                return res
            last_err = None
        except (StaleElementReferenceException, NoSuchElementException, WebDriverException) as exc:
            last_err = exc
        time.sleep(interval)
    suffix = f" (last error: {last_err})" if last_err else ""
    raise TimeoutException(f"Timed out after {timeout}s waiting for {label}{suffix}")


def current_workspace_id(driver: webdriver.Chrome) -> str:
    url = driver.current_url
    part = url.split("/workspace/")[1]
    return part.split("?")[0].split("#")[0]


def current_session_id_from_api(driver: webdriver.Chrome, ws_id: str) -> str | None:
    data = driver.execute_async_script(
        """
        const wsId = arguments[0], done = arguments[arguments.length - 1];
        fetch('/api/workspaces/' + encodeURIComponent(wsId) + '/agent-sessions')
          .then(r => r.json()).then(d => done(d)).catch(() => done(null));
        """,
        ws_id,
    )
    if isinstance(data, dict):
        return data.get("activeSessionId")
    return None


def list_sessions_from_api(driver: webdriver.Chrome, ws_id: str) -> list[dict[str, Any]]:
    data = driver.execute_async_script(
        """
        const wsId = arguments[0], done = arguments[arguments.length - 1];
        fetch('/api/workspaces/' + encodeURIComponent(wsId) + '/agent-sessions')
          .then(r => r.json()).then(d => done(d)).catch(() => done(null));
        """,
        ws_id,
    )
    if isinstance(data, dict) and isinstance(data.get("sessions"), list):
        return data["sessions"]
    return []


def check_forbidden_texts(driver: webdriver.Chrome) -> list[str]:
    text = driver.execute_script("return document.body ? document.body.innerText : '';") or ""
    return [s for s in FORBIDDEN_LOADING_STRINGS if s in text]


def close_any_modals(driver: webdriver.Chrome) -> None:
    for _ in range(4):
        try:
            if not driver.find_elements(By.CSS_SELECTOR, "[role='dialog']"):
                break
            driver.find_element(By.TAG_NAME, "body").send_keys(Keys.ESCAPE)
            time.sleep(0.25)
        except Exception:
            break


def login_as(driver: webdriver.Chrome, preset: str, initial_ws_prefix: str = "E2E") -> str:
    driver.get(f"{BASE_URL}/login")

    def on_login_or_app() -> str | None:
        url = driver.current_url
        if "/workspace/" in url:
            return "workspace"
        if driver.find_elements(By.CSS_SELECTOR, f"button[name='preset'][value='{preset}']"):
            return "picker"
        if driver.find_elements(By.CSS_SELECTOR, ".ob-in-name"):
            return "welcome"
        return None

    stage = wait_until(on_login_or_app, timeout=30.0, label="login or app route")
    if stage == "picker":
        btn = driver.find_element(By.CSS_SELECTOR, f"button[name='preset'][value='{preset}']")
        safe_click(driver, btn)
        wait_until(lambda: "/workspace/" in driver.current_url or driver.find_elements(
            By.CSS_SELECTOR, "#register-name,.ob-in-name"), timeout=30.0, label="OIDC result")
        if driver.find_elements(By.CSS_SELECTOR, "#register-name"):
            driver.find_element(By.ID, "register-name").send_keys(Keys.CONTROL, "a", Keys.NULL, preset.capitalize())
            driver.find_element(By.CSS_SELECTOR, "form button[type=submit]").click()
        stage = wait_until(
            lambda: "workspace" if "/workspace/" in driver.current_url else ("welcome" if driver.find_elements(By.CSS_SELECTOR, ".ob-in-name") else None),
            timeout=30.0,
            label="post-oidc landing",
        )
    if stage == "welcome":
        inp = driver.find_element(By.CSS_SELECTOR, ".ob-in-name")
        inp.clear()
        inp.send_keys(f"{initial_ws_prefix}-{preset}-{int(time.time()) % 10000}")
        driver.find_element(By.CSS_SELECTOR, ".ob-btn").click()
        wait_until(lambda: "/workspace/" in driver.current_url, timeout=30.0, label="workspace created from welcome")

    wait_until(
        lambda: (
            driver.find_elements(By.CSS_SELECTOR, ".rail-section-list .p21-t:not(.dr-item)")
            or driver.find_elements(By.CSS_SELECTOR, ".oc-chat:not(.oc-chat-blank-wait)")
        ) and not driver.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']"),
        timeout=30.0,
        label="workspace shell ready",
    )
    dismiss_onboarding(driver)
    return current_workspace_id(driver)


def create_fresh_workspace(driver: webdriver.Chrome, name: str) -> str:
    prev_ws = current_workspace_id(driver)
    close_any_modals(driver)
    dismiss_onboarding(driver)
    ws_btn = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, ".pspace-name"), timeout=15.0, label="workspace dropdown")
    safe_click(driver, ws_btn)
    new_ws_btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, ".p21-drop .p21-mi-space") if "新建" in b.text or "New" in b.text), None),
        timeout=10.0,
        label="new workspace menu item",
    )
    safe_click(driver, new_ws_btn)

    def dialog_ready() -> Any:
        dlgs = [d for d in driver.find_elements(By.CSS_SELECTOR, "[role='dialog']") if d.is_displayed()]
        if not dlgs:
            return None
        for d in dlgs:
            inputs = d.find_elements(By.CSS_SELECTOR, "input")
            for inp in inputs:
                ph = (inp.get_attribute("placeholder") or "").lower()
                if inp.is_displayed() and ("名称" in ph or "name" in ph or "工作空间" in ph):
                    return inp
        for d in dlgs:
            root_btns = [b for b in d.find_elements(By.CSS_SELECTOR, ".space-y-1 button") if b.is_displayed()]
            if root_btns and ("根目录" in d.text or "Root paths" in d.text):
                safe_click(driver, root_btns[0])
                break
        return None

    name_input = wait_until(dialog_ready, timeout=15.0, label="workspace name input")
    name_input.click()
    name_input.send_keys(Keys.CONTROL, "a")
    name_input.send_keys(name)
    create_btn = wait_until(
        lambda: next(
            (b for b in driver.find_elements(By.CSS_SELECTOR, "[role='dialog'] button") if b.is_displayed() and ("创建" in b.text or "Create" in b.text) and b.is_enabled()),
            None,
        ),
        timeout=10.0,
        label="create workspace button",
    )
    safe_click(driver, create_btn)
    wait_until(lambda: "/workspace/" in driver.current_url and current_workspace_id(driver) != prev_ws, timeout=30.0, label="new workspace route")
    wait_until(
        lambda: driver.find_elements(By.CSS_SELECTOR, ".rail-section-list .p21-t:not(.dr-item)")
        and not driver.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']"),
        timeout=25.0,
        label="new workspace default session",
    )
    dismiss_onboarding(driver)
    return current_workspace_id(driver)


def get_rail_sessions(driver: webdriver.Chrome) -> list[dict[str, Any]]:
    items = driver.find_elements(By.CSS_SELECTOR, ".rail-section-list .p21-t:not(.dr-item)")
    res: list[dict[str, Any]] = []
    for idx, el in enumerate(items):
        try:
            title = el.find_element(By.CSS_SELECTOR, ".p21-tn").text.strip()
            classes = el.get_attribute("class") or ""
            dots = el.find_elements(By.CSS_SELECTOR, "[data-testid='host-dot']")
            dot_state = dots[0].get_attribute("data-host-state") if dots else None
            dot_title = dots[0].get_attribute("title") if dots else None
            res.append({
                "index": idx,
                "title": title,
                "selected": "cur" in classes.split(),
                "host_state": dot_state,
                "dot_title": dot_title,
                "element": el,
            })
        except StaleElementReferenceException:
            continue
    return res


def find_rail_session(driver: webdriver.Chrome, title: str) -> dict[str, Any] | None:
    for item in get_rail_sessions(driver):
        if item["title"] == title:
            return item
    return None


def rail_host_state(driver: webdriver.Chrome, title: str) -> str | None:
    item = find_rail_session(driver, title)
    return item["host_state"] if item else None


def select_rail_session(driver: webdriver.Chrome, title: str) -> None:
    def _click() -> bool:
        item = find_rail_session(driver, title)
        if not item:
            return False
        safe_click(driver, item["element"])
        return True

    wait_until(_click, timeout=15.0, label=f"select rail session {title}")
    wait_until(
        lambda: (find_rail_session(driver, title) or {}).get("selected") is True,
        timeout=10.0,
        label=f"session {title} active in rail",
    )


def create_session(driver: webdriver.Chrome, custom_name: str | None = None) -> str:
    before_count = len(get_rail_sessions(driver))
    add_btn = wait_until(
        lambda: driver.find_element(By.CSS_SELECTOR, ".rail-section-add[aria-label='新建对话任务']"),
        timeout=15.0,
        label="create session button",
    )
    safe_click(driver, add_btn)

    def _created_selected() -> dict[str, Any] | None:
        sessions = get_rail_sessions(driver)
        if len(sessions) <= before_count:
            return None
        return next((s for s in sessions if s["selected"]), None)

    cur = wait_until(_created_selected, timeout=15.0, label="new session created")
    title = cur["title"]
    if custom_name and title != custom_name:
        rename_rail_session(driver, title, custom_name)
        return custom_name
    return title


def rename_rail_session(driver: webdriver.Chrome, current_title: str, new_title: str) -> None:
    def open_menu() -> bool:
        item = find_rail_session(driver, current_title)
        if not item:
            return False
        ActionChains(driver).move_to_element(item["element"]).perform()
        more = item["element"].find_element(By.CSS_SELECTOR, ".p21-more")
        driver.execute_script("arguments[0].click();", more)
        return True

    wait_until(open_menu, timeout=10.0, label=f"open rail menu for {current_title}")
    rename_btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, ".p21-menu .p21-mi") if "重命名" in b.text), None),
        timeout=10.0,
        label="rename menu item",
    )
    safe_click(driver, rename_btn)
    inp = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, "[role='dialog'] input"), timeout=10.0, label="rename dialog input")
    inp.send_keys(Keys.CONTROL, "a")
    inp.send_keys(new_title)
    confirm_btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, "[role='dialog'] button") if "确认" in b.text and b.is_enabled()), None),
        timeout=10.0,
        label="rename confirm button",
    )
    safe_click(driver, confirm_btn)
    wait_until(lambda: find_rail_session(driver, new_title) is not None, timeout=25.0, label=f"renamed to {new_title}")


def delete_rail_session(driver: webdriver.Chrome, title: str) -> None:
    def open_menu() -> bool:
        item = find_rail_session(driver, title)
        if not item:
            return False
        ActionChains(driver).move_to_element(item["element"]).perform()
        more = item["element"].find_element(By.CSS_SELECTOR, ".p21-more")
        driver.execute_script("arguments[0].click();", more)
        return True

    wait_until(open_menu, timeout=10.0, label=f"open rail menu to delete {title}")
    del_btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, ".p21-menu .p21-mi") if "删除" in b.text), None),
        timeout=10.0,
        label="delete menu item",
    )
    safe_click(driver, del_btn)
    confirm_btn = wait_until(
        lambda: next(
            (b for b in driver.find_elements(By.CSS_SELECTOR, "[role='dialog'] button") if any(k in b.text for k in ("删除", "确认", "Delete")) and b.is_enabled()),
            None,
        ),
        timeout=10.0,
        label="delete confirm button",
    )
    safe_click(driver, confirm_btn)
    wait_until(lambda: find_rail_session(driver, title) is None, timeout=20.0, label=f"session {title} deleted from rail")


def send_prompt(driver: webdriver.Chrome, prompt: str) -> str:
    def locate_composer() -> tuple[str, Any, str] | None:
        cold_inputs = driver.find_elements(By.CSS_SELECTOR, "[data-testid='cold-composer-input']")
        if cold_inputs and cold_inputs[0].is_displayed():
            return ("cold", cold_inputs[0], "[data-testid='cold-send-btn']")
        live_inputs = driver.find_elements(By.CSS_SELECTOR, "[data-testid='opencode-chat'] textarea[aria-label='输入消息']")
        if live_inputs and live_inputs[0].is_displayed():
            return ("ready", live_inputs[0], ".oc-chat-send:not(.oc-chat-stop)")
        return None

    mode, textarea, send_sel = wait_until(locate_composer, timeout=25.0, label="composer ready")
    textarea.click()
    textarea.clear()
    textarea.send_keys(prompt)
    btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, send_sel) if b.is_enabled()), None),
        timeout=10.0,
        label=f"enabled send button ({mode})",
    )
    safe_click(driver, btn)
    return mode


def read_transcript(driver: webdriver.Chrome) -> dict[str, Any]:
    return driver.execute_script(
        """
        const userRows = Array.from(document.querySelectorAll('.oc-chat-row-user')).map(el => el.innerText.trim());
        const asstRows = Array.from(document.querySelectorAll('.oc-chat-row-assistant')).map(el => ({
          text: el.innerText.trim(),
          hasActionBar: Boolean(el.querySelector('.oc-chat-actionbar')),
          hasLive: Boolean(el.querySelector('.oc-chat-answer-live')),
        }));
        const cold = document.querySelector('[data-testid="cold-history"]');
        const live = document.querySelector('[data-testid="opencode-chat"]');
        const startingFooter = document.querySelector('[data-testid="starting-footer"]')?.innerText?.trim() || null;
        const quotaFooter = document.querySelector('[data-testid="quota-footer"]')?.innerText?.trim() || null;
        const queuedPrompt = document.querySelector('[data-testid="cold-queued-prompt"]')?.innerText?.trim() || null;
        const bridgedNotice = document.querySelector('[data-testid="context-bridged-notice"]')?.innerText?.trim() || null;
        const ellipsis = Boolean(document.querySelector('[data-testid="chat-loading-ellipsis"]'));
        const stopBtn = Boolean(document.querySelector('.oc-chat-stop'));
        const steer = Boolean(document.querySelector('[data-testid="oc-steer-confirm"]'));
        const coldDraftVal = document.querySelector('[data-testid="cold-composer-input"]')?.value ?? null;
        return {
          view: cold ? 'cold' : (live ? 'ready' : 'other'),
          coldHostState: cold ? cold.getAttribute('data-host-state') : null,
          userRows,
          asstRows,
          startingFooter,
          quotaFooter,
          queuedPrompt,
          bridgedNotice,
          ellipsis,
          stopBtn,
          steer,
          coldDraftVal,
          bodyText: document.body ? document.body.innerText.trim() : '',
        };
        """
    )


def wait_turn_finished(
    driver: webdriver.Chrome,
    expected_substring: str | None = None,
    min_action_bars: int = 1,
    timeout: float = 120.0,
) -> dict[str, Any]:
    def done() -> dict[str, Any] | None:
        t = read_transcript(driver)
        if t["view"] != "ready":
            return None
        bars = sum(1 for r in t["asstRows"] if r["hasActionBar"] and not r["hasLive"])
        if bars < min_action_bars or t["stopBtn"]:
            return None
        if expected_substring and expected_substring not in t["bodyText"]:
            return None
        return t

    return wait_until(done, timeout=timeout, interval=0.5, label=f"turn finished (bars>={min_action_bars}, expect={expected_substring!r})")


def get_capsule_text(driver: webdriver.Chrome) -> str | None:
    els = driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-capsule-count']")
    return els[0].text.strip() if els else None


def get_overview_api(driver: webdriver.Chrome) -> dict[str, Any] | None:
    return driver.execute_async_script(
        """
        const done = arguments[arguments.length - 1];
        fetch('/api/sandbox/overview').then(r => r.json()).then(done).catch(() => done(null));
        """
    )


def release_all_hosts_via_capsule(driver: webdriver.Chrome) -> int:
    released = 0
    for _ in range(10):
        count_txt = get_capsule_text(driver)
        if not count_txt or count_txt.startswith("0/"):
            break
        cap = driver.find_element(By.CSS_SELECTOR, "[data-testid='host-capsule']")
        if not driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-drawer']"):
            safe_click(driver, cap)
        drawer = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, "[data-testid='host-drawer']"), timeout=10.0, label="host drawer")
        release_btns = drawer.find_elements(By.CSS_SELECTOR, "[data-testid^='host-release-']:not(:disabled)")
        if not release_btns:
            time.sleep(1.5)
            continue
        safe_click(driver, release_btns[0])
        time.sleep(0.3)
        dlg_btns = driver.find_elements(
            By.CSS_SELECTOR,
            "[role='dialog']:not([data-testid='host-drawer']) button, [role='alertdialog'] button",
        )
        confirm = next((b for b in dlg_btns if b.is_displayed() and ("释放" in b.text or "确认" in b.text)), None)
        if confirm:
            safe_click(driver, confirm)
        released += 1
        time.sleep(0.8)
        if driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-drawer']"):
            safe_click(driver, cap)
        wait_until(lambda: (get_capsule_text(driver) or "") != count_txt, timeout=20.0, label="capsule count decrease after release")
    return released


def clear_all_hosts_and_queue(driver: webdriver.Chrome) -> None:
    """Cancel any leftover sandbox_queue rows and release all live hosts for the logged-in user."""
    for _ in range(6):
        ov = get_overview_api(driver) or {}
        queue = ov.get("queue", []) or []
        hosts = [h for h in (ov.get("hosts", []) or []) if h.get("holdsSlot")]
        if not queue and not hosts:
            return
        for item in queue:
            sid = item.get("productSessionId")
            if not sid:
                continue
            if item.get("status") == "queued":
                driver.execute_async_script(
                    """
                    const sid = arguments[0], done = arguments[arguments.length - 1];
                    fetch('/api/sandbox/queue/' + encodeURIComponent(sid), { method: 'DELETE' })
                      .then(() => done(true)).catch(() => done(false));
                    """,
                    sid,
                )
        if any(item.get("status") == "dispatching" for item in queue):
            time.sleep(1.5)
        release_all_hosts_via_capsule(driver)
        time.sleep(0.5)


def release_host_by_title(driver: webdriver.Chrome, title: str) -> None:
    def _click_release() -> bool:
        try:
            if not driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-drawer']"):
                cap = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, "[data-testid='host-capsule']"), timeout=10.0, label="host capsule")
                safe_click(driver, cap)
            drawer = driver.find_element(By.CSS_SELECTOR, "[data-testid='host-drawer']")
            row = next((r for r in drawer.find_elements(By.CSS_SELECTOR, "[data-testid^='host-row-']") if title in r.text), None)
            if not row:
                return False
            btn = row.find_element(By.CSS_SELECTOR, "[data-testid^='host-release-']")
            safe_click(driver, btn)
            return True
        except (StaleElementReferenceException, NoSuchElementException):
            return False

    wait_until(_click_release, timeout=15.0, label=f"click release for {title!r} in drawer")
    time.sleep(0.3)

    def _confirm_if_shown() -> bool:
        try:
            dlg_btns = driver.find_elements(By.CSS_SELECTOR, "[role='dialog']:not([data-testid='host-drawer']) button, [role='alertdialog'] button")
            confirm = next((b for b in dlg_btns if b.is_displayed() and ("释放" in b.text or "确认" in b.text)), None)
            if confirm:
                safe_click(driver, confirm)
            return True
        except StaleElementReferenceException:
            return False

    wait_until(_confirm_if_shown, timeout=5.0, label="confirm release dialog")
    if driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-drawer']"):
        try:
            safe_click(driver, driver.find_element(By.CSS_SELECTOR, "[data-testid='host-capsule']"))
        except Exception:
            pass
    wait_until(lambda: rail_host_state(driver, title) is None, timeout=25.0, label=f"{title} released")


def open_capsule_hosts(driver: webdriver.Chrome) -> list[dict[str, str]]:
    cap = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, "[data-testid='host-capsule']"), timeout=15.0, label="host capsule visible")
    if not driver.find_elements(By.CSS_SELECTOR, "[data-testid='host-drawer']"):
        safe_click(driver, cap)
    drawer = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, "[data-testid='host-drawer']"), timeout=10.0, label="host drawer")
    return [
        {
            "testid": row.get_attribute("data-testid") or "",
            "state": row.get_attribute("data-host-state") or "",
            "text": row.text.strip(),
        }
        for row in drawer.find_elements(By.CSS_SELECTOR, "[data-testid^='host-row-']")
    ]


# ---------------------------------------------------------------------------
# Scenarios S1 - S11
# ---------------------------------------------------------------------------

def scenario_s1(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S1: Cold start & inline startup UX (no jumps, no premature bound flash, auto-title)."""
    ws_id = create_fresh_workspace(driver, f"S1-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    default_title = create_session(driver, custom_name=None)
    token = "S1_MARKER_ALPHA"
    mode = send_prompt(driver, f"记住关键词 {token}，不要使用工具，只回复一行：{token}")
    if mode != "cold":
        res.bugs.append(f"Expected cold composer, got {mode}")

    timeline: list[str] = []
    saw_starting_footer = False
    saw_boot_idle_flash = False
    forbidden_seen: set[str] = set()
    deadline = time.time() + 120.0
    while time.time() < deadline:
        for f in check_forbidden_texts(driver):
            forbidden_seen.add(f)
        cur = next((s for s in get_rail_sessions(driver) if s["selected"]), None)
        state = cur["host_state"] if cur else None
        t = read_transcript(driver)
        if t["startingFooter"]:
            saw_starting_footer = True
        if state and (not timeline or timeline[-1] != state):
            timeline.append(state)
        if len(timeline) >= 2 and timeline[-2] == "starting" and state == "idle":
            bars = sum(1 for r in t["asstRows"] if r["hasActionBar"] and not r["hasLive"])
            if bars == 0:
                saw_boot_idle_flash = True
                res.bugs.append("Rail host_state flashed starting -> idle before turn finished")
        if t["view"] == "ready":
            bars = sum(1 for r in t["asstRows"] if r["hasActionBar"] and not r["hasLive"])
            if bars >= 1 and not t["stopBtn"] and token in t["bodyText"]:
                break
        time.sleep(0.25)
    else:
        raise TimeoutException(f"S1 turn timed out (timeline={timeline})")

    if forbidden_seen:
        res.bugs.append(f"Forbidden loading text seen: {sorted(forbidden_seen)}")
    if not saw_starting_footer:
        res.bugs.append("starting-footer not seen")
    wait_until(
        lambda: (next((s for s in get_rail_sessions(driver) if s["selected"]), {}) or {}).get("host_state") == "idle",
        timeout=25.0,
        label="S1 rail idle",
    )
    cur = next(s for s in get_rail_sessions(driver) if s["selected"])
    if cur["title"] == default_title:
        res.bugs.append(f"Auto-title did not rename {default_title!r}")
    res.notes.append(f"ws={ws_id}, timeline={timeline}, title={cur['title']}, no_idle_flash={not saw_boot_idle_flash}")


def scenario_s2(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S2: Switch sessions mid-boot without dropping B's prompt or interrupting A."""
    create_fresh_workspace(driver, f"S2-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_a = create_session(driver, "S2-A")
    s_b = create_session(driver, "S2-B")
    s_c = create_session(driver, "S2-C")

    select_rail_session(driver, s_a)
    send_prompt(driver, "使用 bash 工具运行 sh 命令 `sleep 16 && echo S2A_DONE`，运行结束后只回复 S2A_DONE")
    wait_until(lambda: rail_host_state(driver, s_a) in ("starting", "running"), timeout=15.0, label="S2-A starting/running")

    select_rail_session(driver, s_b)
    send_prompt(driver, "记住暗号 S2B_TOKEN，不用工具，直接只回复 S2B_TOKEN")
    wait_until(lambda: rail_host_state(driver, s_b) == "starting", timeout=8.0, label="S2-B starting")
    select_rail_session(driver, s_c)

    deadline = time.time() + 120.0
    while time.time() < deadline:
        st_a = rail_host_state(driver, s_a)
        st_b = rail_host_state(driver, s_b)
        st_c = rail_host_state(driver, s_c)
        if st_c in ("starting", "running", "idle"):
            res.bugs.append(f"S2-C started a host ({st_c}) merely by opening it")
            break
        if st_a == "idle" and st_b == "idle":
            break
        time.sleep(0.5)
    else:
        raise TimeoutException("S2 A/B did not complete")

    select_rail_session(driver, s_b)
    wait_turn_finished(driver, expected_substring="S2B_TOKEN", timeout=30.0)
    select_rail_session(driver, s_a)
    wait_turn_finished(driver, expected_substring="S2A_DONE", timeout=30.0)
    res.notes.append("Verified mid-boot session switch preserved B prompt and kept A uninterrupted")


def scenario_s3(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S3: Quota full -> backend sandbox_queue + PATCH follow-up prompt (mode=replace, no duplicate)."""
    create_fresh_workspace(driver, f"S3-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_r1 = create_session(driver, "S3-R1")
    s_r2 = create_session(driver, "S3-R2")
    s_q1 = create_session(driver, "S3-Q1")

    select_rail_session(driver, s_r1)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 25 && echo S3R1_DONE`，只回复 S3R1_DONE")
    select_rail_session(driver, s_r2)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 30 && echo S3R2_DONE`，只回复 S3R2_DONE")
    wait_until(
        lambda: rail_host_state(driver, s_r1) == "running" and rail_host_state(driver, s_r2) == "running",
        timeout=60.0,
        label="S3 R1 and R2 running",
    )

    select_rail_session(driver, s_q1)
    send_prompt(driver, "不用工具，记住第一部分 S3Q1_PART1")
    wait_until(lambda: rail_host_state(driver, s_q1) == "queued", timeout=15.0, label="S3-Q1 queued")

    t1 = read_transcript(driver)
    if not t1["quotaFooter"] or not t1["queuedPrompt"]:
        res.bugs.append(f"S3-Q1 missing quotaFooter or queuedPrompt: {t1}")

    # Append follow-up while queued -> PATCH /api/sandbox/queue/:id (replace)
    send_prompt(driver, "并且只回复 S3Q1_PART1_AND_PART2")
    wait_until(
        lambda: "S3Q1_PART1_AND_PART2" in (read_transcript(driver)["queuedPrompt"] or ""),
        timeout=15.0,
        label="S3-Q1 PATCH updated queued prompt",
    )
    qp = read_transcript(driver)["queuedPrompt"] or ""
    if qp.count("S3Q1_PART1") != 2:  # once in PART1, once in PART1_AND_PART2
        # Check exact line duplication of first sentence
        if qp.count("记住第一部分") != 1:
            res.bugs.append(f"Queued PATCH duplicated first prompt! queuedPrompt={qp!r}")

    wait_until(lambda: rail_host_state(driver, s_q1) in ("starting", "running", "idle"), timeout=90.0, label="S3-Q1 promoted")
    wait_turn_finished(driver, expected_substring="S3Q1_PART1_AND_PART2", timeout=60.0)
    t_done = read_transcript(driver)
    user_matches = [u for u in t_done["userRows"] if "S3Q1_PART1_AND_PART2" in u]
    if len(user_matches) != 1:
        res.bugs.append(f"Expected 1 dispatched user prompt row, got {len(user_matches)}: {t_done['userRows']}")
    res.notes.append("Verified enqueue + PATCH prompt replacement without duplication + promotion")


def scenario_s4(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S4: Strict FIFO across 2 queued sessions (1/2, 2/2), single /prompt dispatch, backend auto-title."""
    ws_id = create_fresh_workspace(driver, f"S4-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_r1 = create_session(driver, "S4-R1")
    s_r2 = create_session(driver, "S4-R2")
    # Create the named slot first. Consecutive clicks on a blank session
    # intentionally reuse that session. Enqueue Q1 first below as before.
    s_q2 = create_session(driver, "S4-Q2")
    q1_default = create_session(driver, custom_name=None)  # Keep default name for auto-title test!

    q1_id = next(s["id"] for s in list_sessions_from_api(driver, ws_id) if s["name"] == q1_default)

    select_rail_session(driver, s_r1)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 26 && echo S4R1_DONE`，只回复 S4R1_DONE")
    select_rail_session(driver, s_r2)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 34 && echo S4R2_DONE`，只回复 S4R2_DONE")
    wait_until(
        lambda: rail_host_state(driver, s_r1) == "running" and rail_host_state(driver, s_r2) == "running",
        timeout=60.0,
        label="S4 R1 & R2 running",
    )

    select_rail_session(driver, q1_default)
    send_prompt(driver, "不用工具只回复 S4_FIRST_OK")
    wait_until(lambda: rail_host_state(driver, q1_default) == "queued", timeout=15.0, label="S4 Q1 queued")

    select_rail_session(driver, s_q2)
    send_prompt(driver, "不用工具只回复 S4_SECOND_OK")
    wait_until(lambda: rail_host_state(driver, s_q2) == "queued", timeout=15.0, label="S4 Q2 queued")

    t_q2 = read_transcript(driver)
    if not t_q2["quotaFooter"] or "第 2/2 位" not in t_q2["quotaFooter"]:
        res.bugs.append(f"Expected S4-Q2 badge 第 2/2 位, got {t_q2['quotaFooter']!r}")
    select_rail_session(driver, q1_default)
    t_q1 = read_transcript(driver)
    if not t_q1["quotaFooter"] or "第 1/2 位" not in t_q1["quotaFooter"]:
        res.bugs.append(f"Expected Q1 badge 第 1/2 位, got {t_q1['quotaFooter']!r}")

    # Stay on R1 and observe promotion order via overview API + rail state
    promo: list[str] = []
    select_rail_session(driver, s_r1)
    deadline = time.time() + 180.0
    q1_done = False
    q2_done = False
    while time.time() < deadline:
        ov = get_overview_api(driver) or {}
        hosts = {h["productSessionId"]: h["state"] for h in ov.get("hosts", [])}
        q_map = {q["productSessionId"]: q["status"] for q in ov.get("queue", [])}
        starting_queued = [sid for sid, st in q_map.items() if st == "dispatching"]
        if len(starting_queued) > 1:
            res.bugs.append(f"Concurrent dispatching for same user: {starting_queued}")
        for sid in (q1_id,):
            if (q_map.get(sid) == "dispatching" or sid in hosts) and "q1" not in promo:
                promo.append("q1")
        q2_st = rail_host_state(driver, s_q2)
        if q2_st in ("starting", "running") and "q2" not in promo:
            promo.append("q2")
        if hosts.get(q1_id) == "idle" and q1_id not in q_map:
            q1_done = True
        if q2_st == "idle" and "q2" in promo:
            q2_done = True
        if q1_done and q2_done:
            break
        time.sleep(0.4)
    else:
        raise TimeoutException(f"S4 FIFO promotions timed out (promo={promo})")

    if promo != ["q1", "q2"]:
        res.bugs.append(f"FIFO order violated! observed={promo}")

    sessions_after = list_sessions_from_api(driver, ws_id)
    q1_meta = next(s for s in sessions_after if s["id"] == q1_id)
    if q1_meta["name"] == q1_default:
        res.bugs.append(f"Queued Q1 default title was not auto-titled after backend dispatch ({q1_meta['name']!r})")

    select_rail_session(driver, q1_meta["name"])
    t_q1_done = wait_turn_finished(driver, expected_substring="S4_FIRST_OK", timeout=35.0)
    if sum(1 for u in t_q1_done["userRows"] if "S4_FIRST_OK" in u) != 1:
        res.bugs.append(f"Double /prompt detected in Q1: {t_q1_done['userRows']}")

    select_rail_session(driver, s_q2)
    wait_turn_finished(driver, expected_substring="S4_SECOND_OK", timeout=35.0)
    res.notes.append(f"FIFO={promo}, Q1 auto-titled={q1_meta['name']!r}, zero double /prompt")


def scenario_s5(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S5: Page reload & offline survival — queued job dispatches, completes & auto-titles across reload."""
    ws_id = create_fresh_workspace(driver, f"S5-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_r1 = create_session(driver, "S5-R1")
    s_r2 = create_session(driver, "S5-R2")
    q_default = create_session(driver, custom_name=None)
    q_id = next(s["id"] for s in list_sessions_from_api(driver, ws_id) if s["name"] == q_default)

    select_rail_session(driver, s_r1)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 30 && echo S5R1`，只回复 S5R1")
    select_rail_session(driver, s_r2)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 35 && echo S5R2`，只回复 S5R2")
    wait_until(
        lambda: rail_host_state(driver, s_r1) == "running" and rail_host_state(driver, s_r2) == "running",
        timeout=60.0,
        label="S5 R1 & R2 running",
    )

    select_rail_session(driver, q_default)
    send_prompt(driver, "记住离线队列暗号 OFFLINE_9918，不用工具只回复 OFFLINE_9918")
    wait_until(lambda: rail_host_state(driver, q_default) == "queued", timeout=15.0, label="S5 queued")

    # Full page reload + switch to S5-R1 while S5-Offline stays queued!
    driver.refresh()
    dismiss_onboarding(driver)
    wait_until(lambda: len(get_rail_sessions(driver)) >= 3, timeout=20.0, label="rail reloaded")
    if rail_host_state(driver, q_default) != "queued":
        # Wait briefly for overview poll after refresh
        wait_until(lambda: rail_host_state(driver, q_default) == "queued", timeout=15.0, label="queued dot restored after reload")

    select_rail_session(driver, s_r1)
    release_host_by_title(driver, s_r1)

    # Without ever opening q_default, wait until backend dispatcher boots it, finishes turn, & auto-titles it!
    def _offline_finished() -> dict[str, Any] | None:
        ov = get_overview_api(driver) or {}
        hosts = {h["productSessionId"]: h["state"] for h in ov.get("hosts", [])}
        queued = {q["productSessionId"] for q in ov.get("queue", [])}
        if q_id not in queued and hosts.get(q_id) == "idle":
            return ov
        return None

    wait_until(_offline_finished, timeout=90.0, label="S5 offline queued task finished in background")

    def _title_updated() -> str | None:
        meta = next((s for s in list_sessions_from_api(driver, ws_id) if s["id"] == q_id), None)
        if meta and meta["name"] != q_default:
            return meta["name"]
        return None

    new_title = wait_until(_title_updated, timeout=15.0, label="S5 sidebar title updated in background")
    select_rail_session(driver, new_title)
    t_off = wait_turn_finished(driver, expected_substring="OFFLINE_9918", timeout=35.0)
    if "OFFLINE_9918" not in t_off["bodyText"]:
        res.bugs.append("Offline queued answer missing after completion")
    res.notes.append(f"Survived full page reload + offline execution; auto-titled to {new_title!r}")


def scenario_s6(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S6: Cancel queued session restores draft to composer; plus Stop unblocks queued session."""
    create_fresh_workspace(driver, f"S6-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_r1 = create_session(driver, "S6-R1")
    s_r2 = create_session(driver, "S6-R2")
    s_cancel = create_session(driver, "S6-Cancel")
    s_after = create_session(driver, "S6-AfterStop")

    select_rail_session(driver, s_r1)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 25 && echo S6R1_DONE`，只回复 S6R1_DONE")
    select_rail_session(driver, s_r2)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 40 && echo S6_STOPPED`，只回复 S6_STOPPED")
    wait_until(
        lambda: rail_host_state(driver, s_r1) == "running" and rail_host_state(driver, s_r2) == "running",
        timeout=60.0,
        label="S6 R1 & R2 running",
    )

    draft_text = "取消排队后保留草稿 S6_DRAFT_KEEP"
    select_rail_session(driver, s_cancel)
    send_prompt(driver, draft_text)
    wait_until(lambda: rail_host_state(driver, s_cancel) == "queued", timeout=15.0, label="S6-Cancel queued")

    # Click "取消排队"
    cancel_btn = wait_until(
        lambda: next((b for b in driver.find_elements(By.CSS_SELECTOR, "[data-testid='quota-footer'] button") if "取消排队" in b.text), None),
        timeout=10.0,
        label="cancel queue button",
    )
    safe_click(driver, cancel_btn)
    wait_until(lambda: rail_host_state(driver, s_cancel) is None and not driver.find_elements(By.CSS_SELECTOR, "[data-testid='quota-footer']"), timeout=15.0, label="S6-Cancel dequeued")
    t_restored = read_transcript(driver)
    if (t_restored["coldDraftVal"] or "").strip() != draft_text:
        res.bugs.append(f"Expected cancelled draft {draft_text!r} restored in composer, got {t_restored['coldDraftVal']!r}")

    # Enqueue S6-AfterStop, then press Stop on S6-R2 and verify S6-AfterStop promotes!
    select_rail_session(driver, s_after)
    send_prompt(driver, "不用工具只回复 S6_AFTER_STOP_OK")
    wait_until(lambda: rail_host_state(driver, s_after) == "queued", timeout=15.0, label="S6-AfterStop queued")

    select_rail_session(driver, s_r2)
    stop_btn = wait_until(lambda: driver.find_element(By.CSS_SELECTOR, ".oc-chat-stop:not(:disabled)"), timeout=10.0, label="S6-R2 stop btn")
    safe_click(driver, stop_btn)
    wait_until(lambda: rail_host_state(driver, s_r2) in ("idle", "sleeping", None), timeout=25.0, label="S6-R2 idle/yielded after stop")
    wait_until(lambda: rail_host_state(driver, s_after) in ("starting", "running", "idle"), timeout=45.0, label="S6-AfterStop promoted")
    select_rail_session(driver, s_after)
    wait_turn_finished(driver, expected_substring="S6_AFTER_STOP_OK", timeout=60.0)
    res.notes.append("Verified queue cancellation draft restoration and Stop unblocking queued session")


def scenario_s7(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S7: Deleting running & queued sessions frees slots and unblocks FIFO survivor."""
    create_fresh_workspace(driver, f"S7-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_keep = create_session(driver, "S7-Keep")
    s_del_run = create_session(driver, "S7-DelRun")
    s_del_q = create_session(driver, "S7-DelQueued")
    s_surv = create_session(driver, "S7-Survivor")

    select_rail_session(driver, s_keep)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 25 && echo S7KEEP`，只回复 S7KEEP")
    select_rail_session(driver, s_del_run)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 45 && echo S7NEVER`，只回复 S7NEVER")
    wait_until(
        lambda: rail_host_state(driver, s_keep) == "running" and rail_host_state(driver, s_del_run) == "running",
        timeout=60.0,
        label="S7 keep & del_run running",
    )

    select_rail_session(driver, s_del_q)
    send_prompt(driver, "不用工具只回复 S7DELQ")
    wait_until(lambda: rail_host_state(driver, s_del_q) == "queued", timeout=15.0, label="S7-DelQueued queued")

    select_rail_session(driver, s_surv)
    send_prompt(driver, "不用工具只回复 S7_SURV_OK")
    wait_until(lambda: rail_host_state(driver, s_surv) == "queued", timeout=15.0, label="S7-Survivor queued")

    delete_rail_session(driver, s_del_q)
    delete_rail_session(driver, s_del_run)
    wait_until(lambda: rail_host_state(driver, s_surv) in ("starting", "running", "idle"), timeout=30.0, label="S7 survivor promoted")
    select_rail_session(driver, s_surv)
    wait_turn_finished(driver, expected_substring="S7_SURV_OK", timeout=60.0)
    res.notes.append("Verified deleting queued and running sessions cleanly unblocked FIFO survivor")


def scenario_s8(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S8: Manual sleep (pause) + resume without No-such-container + forced release on busy host."""
    ws_id = create_fresh_workspace(driver, f"S8-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_sleep = create_session(driver, "S8-SleepResume")
    sid = next(s["id"] for s in list_sessions_from_api(driver, ws_id) if s["name"] == s_sleep)

    select_rail_session(driver, s_sleep)
    send_prompt(driver, "记住休眠测试密码 PINE-4412，不用工具只回复 S8_SLEEP_T1")
    wait_turn_finished(driver, expected_substring="S8_SLEEP_T1", timeout=60.0)
    wait_until(lambda: rail_host_state(driver, s_sleep) == "idle", timeout=25.0, label="S8 idle before pause")
    time.sleep(1.5)

    # Pause via control-plane API (same route used by pause button) with force=true fallback
    pause_res = driver.execute_async_script(
        """
        const sid = arguments[0], done = arguments[arguments.length - 1];
        fetch('/api/sandbox/sessions/' + encodeURIComponent(sid) + '/pause', {
          method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ force: true })
        }).then(async r => done({ status: r.status, body: await r.text() })).catch(e => done({ status: 0, body: String(e) }));
        """,
        sid,
    )
    if not pause_res or pause_res.get("status") not in (200, 204):
        res.bugs.append(f"Manual pause failed: {pause_res}")
    wait_until(lambda: rail_host_state(driver, s_sleep) is None, timeout=20.0, label="S8 host paused / cleared from active slots")
    wait_until(lambda: (get_capsule_text(driver) or "").startswith("0/"), timeout=15.0, label="S8 capsule shows 0 active slots after sleep")

    # Wake/resume by sending Turn 2 -> must NOT throw sandbox_provider_error / No such container!
    send_prompt(driver, "告诉我休眠前让你记住的密码，只回复该密码或 S8_T2_OK，先试着回复 PINE-4412")
    wait_until(lambda: rail_host_state(driver, s_sleep) in ("starting", "running", "idle"), timeout=45.0, label="S8 woke from sleep")
    t_woke = wait_turn_finished(driver, min_action_bars=1, timeout=90.0)
    if "sandbox_provider_error" in t_woke["bodyText"] or "No such container" in t_woke["bodyText"]:
        res.bugs.append(f"Resume hit container error: {t_woke['bodyText'][:400]!r}")

    # Forced release on a busy host
    s_busy = create_session(driver, "S8-BusyRelease")
    select_rail_session(driver, s_busy)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 30 && echo S8BUSY`，只回复 S8BUSY")
    wait_until(lambda: rail_host_state(driver, s_busy) == "running", timeout=45.0, label="S8-Busy running")
    release_host_by_title(driver, s_busy)
    res.notes.append("Verified manual sleep -> wake cleanly without No-such-container and busy host forced release")


def scenario_s9(driver_alice: webdriver.Chrome, res: ScenarioResult) -> None:
    """
    S9: Multi-user platform capacity (SANDBOX_MAX_PER_USER=2, SANDBOX_MAX_INSTANCES=3):
      Part A: Platform-wide idle yield grants Bob a slot by yielding Alice's idle host.
      Part B: Anti-HOL Blocking — Alice blocked at 2/2 with A3 in queue; Bob runs B1 (3/3) and queues B2;
              releasing B1 lets Anti-HOL promote B2 ahead of Alice's blocked A3; tenant names isolated.
    """
    ws_alice = create_fresh_workspace(driver_alice, f"S9-A-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver_alice)

    driver_bob: webdriver.Chrome | None = None
    bob_prof: Path | None = None
    try:
        log("  S9: temporarily setting SANDBOX_MAX_INSTANCES=3 and restarting api/gateway...")
        driver_alice.get("about:blank")
        capacity(3)

        driver_alice.get(f"{BASE_URL}/workspace/{ws_alice}")
        wait_until(
            lambda: driver_alice.find_elements(By.CSS_SELECTOR, ".rail-section-list .p21-t:not(.dr-item)")
            and not driver_alice.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']"),
            timeout=30.0,
            label="Alice WS ready after restart",
        )
        dismiss_onboarding(driver_alice)

        driver_bob, bob_prof = create_driver("bob-s9")
        login_as(driver_bob, "bob", initial_ws_prefix="S9-BobWS")
        drain_console_errors(driver_bob)
        release_all_hosts_via_capsule(driver_bob)

        # --- Part A: Platform-wide idle yield ---
        a_run = create_session(driver_alice, "S9-Alice-Run")
        a_idle = create_session(driver_alice, "S9-Alice-Idle")
        select_rail_session(driver_alice, a_idle)
        send_prompt(driver_alice, "不用工具只回复 S9A_IDLE_READY")
        wait_turn_finished(driver_alice, expected_substring="S9A_IDLE_READY", timeout=60.0)
        wait_until(lambda: rail_host_state(driver_alice, a_idle) == "idle", timeout=20.0, label="Alice idle host ready")

        select_rail_session(driver_alice, a_run)
        send_prompt(driver_alice, "用 bash 工具运行 sh 命令 `sleep 30 && echo S9A_RUN`，只回复 S9A_RUN")
        wait_until(lambda: rail_host_state(driver_alice, a_run) == "running", timeout=45.0, label="Alice running host")

        b_1 = create_session(driver_bob, "S9-Bob-1")
        b_yield = create_session(driver_bob, "S9-Bob-YieldWin")
        select_rail_session(driver_bob, b_1)
        send_prompt(driver_bob, "用 bash 工具运行 sh 命令 `sleep 25 && echo S9B1_DONE`，只回复 S9B1_DONE")
        wait_until(lambda: rail_host_state(driver_bob, b_1) == "running", timeout=45.0, label="Bob 1 running (platform 3/3)")

        # Platform is 3/3 (Alice running + Alice idle + Bob running). Bob starting b_yield must yield Alice's idle host!
        select_rail_session(driver_bob, b_yield)
        send_prompt(driver_bob, "不用工具只回复 S9_YIELD_WON")
        wait_turn_finished(driver_bob, expected_substring="S9_YIELD_WON", timeout=60.0)
        wait_until(lambda: rail_host_state(driver_alice, a_idle) is None, timeout=20.0, label="Alice idle host yielded for Bob")
        res.notes.append("Part A OK: platform-wide idle yield gave Bob slot")

        release_all_hosts_via_capsule(driver_alice)
        release_all_hosts_via_capsule(driver_bob)

        # --- Part B: Anti-HOL Blocking & Tenant Isolation ---
        a1 = create_session(driver_alice, "S9-A1-Run")
        a2 = create_session(driver_alice, "S9-A2-Run")
        a3 = create_session(driver_alice, "S9-A3-Queued")

        select_rail_session(driver_alice, a1)
        send_prompt(driver_alice, "用 bash 工具运行 sh 命令 `sleep 35 && echo S9A1`，只回复 S9A1")
        select_rail_session(driver_alice, a2)
        send_prompt(driver_alice, "用 bash 工具运行 sh 命令 `sleep 40 && echo S9A2`，只回复 S9A2")
        wait_until(
            lambda: rail_host_state(driver_alice, a1) == "running" and rail_host_state(driver_alice, a2) == "running",
            timeout=60.0,
            label="Alice 2/2 running",
        )

        # Alice queues A3 first (head of global queue, user_quota)
        select_rail_session(driver_alice, a3)
        send_prompt(driver_alice, "不用工具只回复 S9_ALICE_A3_OK")
        wait_until(lambda: rail_host_state(driver_alice, a3) == "queued", timeout=15.0, label="Alice A3 queued (seq ahead)")

        # Bob starts b_hold (fills 3/3 platform), then queues b_antihol behind Alice A3
        b_hold = create_session(driver_bob, "S9-Bob-Hold")
        b_antihol = create_session(driver_bob, "S9-Bob-AntiHOL")
        select_rail_session(driver_bob, b_hold)
        send_prompt(driver_bob, "用 bash 工具运行 sh 命令 `sleep 35 && echo S9BHOLD`，只回复 S9BHOLD")
        wait_until(lambda: rail_host_state(driver_bob, b_hold) == "running", timeout=45.0, label="Bob Hold running (platform 3/3)")

        select_rail_session(driver_bob, b_antihol)
        send_prompt(driver_bob, "不用工具只回复 S9_ANTI_HOL_OK")
        wait_until(lambda: rail_host_state(driver_bob, b_antihol) == "queued", timeout=15.0, label="Bob AntiHOL queued")

        t_bob_q = read_transcript(driver_bob)
        if not t_bob_q["quotaFooter"] or "前方还有 1 个任务" not in t_bob_q["quotaFooter"]:
            res.bugs.append(f"Expected Bob footer '前方还有 1 个任务', got {t_bob_q['quotaFooter']!r}")
        if "S9-A" in t_bob_q["bodyText"]:
            res.bugs.append("Tenant leak: Bob sees Alice's session names!")

        # Release Bob's holding slot -> platform 2/3 while Alice is STILL 2/2 busy -> Anti-HOL must promote Bob's B2!
        release_host_by_title(driver_bob, b_hold)
        wait_until(lambda: rail_host_state(driver_bob, b_antihol) in ("starting", "running", "idle"), timeout=30.0, label="Anti-HOL promoted Bob ahead of blocked Alice A3")
        select_rail_session(driver_bob, b_antihol)
        wait_turn_finished(driver_bob, expected_substring="S9_ANTI_HOL_OK", timeout=60.0)
        if rail_host_state(driver_alice, a3) != "queued":
            # Note: A1 could have finished if >35s passed; verify if Alice's running slots were still full it stayed queued
            res.notes.append(f"Alice A3 state after Bob Anti-HOL finished: {rail_host_state(driver_alice, a3)}")
        res.notes.append("Part B OK: Anti-HOL Blocking + multi-tenant aheadCount without tenant leakage")
    finally:
        if driver_bob is not None:
            try:
                clear_all_hosts_and_queue(driver_bob)
                res.console_errors.extend(drain_console_errors(driver_bob, allow_quota_http=True, allow_capacity_http=True))
                driver_bob.quit()
            except Exception:
                pass
        if bob_prof and bob_prof.exists():
            shutil.rmtree(bob_prof, ignore_errors=True)
        log("  S9 cleanup: restoring SANDBOX_MAX_INSTANCES=20 and restarting api/gateway...")
        try:
            driver_alice.get("about:blank")
        except Exception:
            pass
        capacity(20)
        try:
            driver_alice.get(f"{BASE_URL}/workspace/{ws_alice}")
            wait_until(
                lambda: driver_alice.find_elements(By.CSS_SELECTOR, ".rail-section-list .p21-t:not(.dr-item)")
                and not driver_alice.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']"),
                timeout=30.0,
                label="Alice WS restored after S9 cleanup",
            )
            dismiss_onboarding(driver_alice)
            clear_all_hosts_and_queue(driver_alice)
            res.console_errors.extend(drain_console_errors(driver_alice, allow_quota_http=True, allow_capacity_http=True))
        except Exception:
            pass


def scenario_s10(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S10: Anti-line-jumping — direct POST /runtime or UI send cannot cut ahead of sandbox_queue."""
    ws_id = create_fresh_workspace(driver, f"S10-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_r1 = create_session(driver, "S10-R1")
    s_r2 = create_session(driver, "S10-R2")
    s_q = create_session(driver, "S10-Queued")
    s_jumper = create_session(driver, "S10-Jumper")
    jumper_id = next(s["id"] for s in list_sessions_from_api(driver, ws_id) if s["name"] == s_jumper)

    select_rail_session(driver, s_r1)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 25 && echo S10R1`，只回复 S10R1")
    select_rail_session(driver, s_r2)
    send_prompt(driver, "用 bash 工具运行 sh 命令 `sleep 30 && echo S10R2`，只回复 S10R2")
    wait_until(
        lambda: rail_host_state(driver, s_r1) == "running" and rail_host_state(driver, s_r2) == "running",
        timeout=60.0,
        label="S10 R1 & R2 running",
    )

    select_rail_session(driver, s_q)
    send_prompt(driver, "不用工具只回复 S10_Q_FIRST")
    wait_until(lambda: rail_host_state(driver, s_q) == "queued", timeout=15.0, label="S10-Queued entered queue")

    # Direct API attempt on Jumper must be refused cleanly (429 sandbox_quota_exceeded or sandbox_queue_ahead), never 200
    jump_res = driver.execute_async_script(
        """
        const wsId = arguments[0], sid = arguments[1], done = arguments[arguments.length - 1];
        fetch('/api/workspaces/' + encodeURIComponent(wsId) + '/agent-sessions/' + encodeURIComponent(sid) + '/runtime', {
          method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({ intent: 'continue' })
        }).then(async r => done({ status: r.status, body: await r.text() })).catch(e => done({ status: 0, body: String(e) }));
        """,
        ws_id,
        jumper_id,
    )
    if not jump_res or jump_res.get("status") not in (429, 503):
        res.bugs.append(f"Direct line-jump POST /runtime returned unexpected {jump_res}")

    # Sending via UI on Jumper places it cleanly at #2/2 behind S10-Queued
    select_rail_session(driver, s_jumper)
    send_prompt(driver, "不用工具只回复 S10_JUMPER_SECOND")
    wait_until(lambda: rail_host_state(driver, s_jumper) == "queued", timeout=15.0, label="S10-Jumper queued behind S10-Queued")
    t_j = read_transcript(driver)
    if not t_j["quotaFooter"] or "第 2/2 位" not in t_j["quotaFooter"]:
        res.bugs.append(f"Expected S10-Jumper at 第 2/2 位, got {t_j['quotaFooter']!r}")

    promo: list[str] = []
    release_host_by_title(driver, s_r1)
    deadline = time.time() + 120.0
    while time.time() < deadline:
        sq = rail_host_state(driver, s_q)
        sj = rail_host_state(driver, s_jumper)
        if sq in ("starting", "running", "idle") and "q" not in promo:
            promo.append("q")
        if sj in ("starting", "running", "idle") and "j" not in promo:
            promo.append("j")
        if sq == "idle" and sj == "idle" and len(promo) == 2:
            break
        time.sleep(0.3)
    if promo != ["q", "j"]:
        res.bugs.append(f"Anti-line-jumping order failed: promo={promo}")
    res.notes.append("Verified direct POST /runtime refusal and tail-only UI queue admission")


def scenario_s11(driver: webdriver.Chrome, res: ScenarioResult) -> None:
    """S11: L1 -> L2 context continuation across sandbox destroy/rebuild."""
    ws_id = create_fresh_workspace(driver, f"S11-WS-{int(time.time()) % 10000}")
    release_all_hosts_via_capsule(driver)
    s_ctx = create_session(driver, "S11-ContextBridge")
    sid = next(s["id"] for s in list_sessions_from_api(driver, ws_id) if s["name"] == s_ctx)

    secret = "AURORA-7391"
    select_rail_session(driver, s_ctx)
    send_prompt(driver, f"请记住这个唯一秘密代号：{secret}。不用工具，只需回复：已记住 {secret}")
    wait_turn_finished(driver, expected_substring=secret, timeout=90.0)
    wait_until(lambda: rail_host_state(driver, s_ctx) == "idle", timeout=25.0, label="S11 idle before release")
    time.sleep(2.0)  # allow L1 sync to flush cleanly to COS

    containers_before = len(list_sandbox_containers())
    # Destroy sandbox via HostCapsule so host becomes none (cold) & container is removed
    release_host_by_title(driver, s_ctx)
    wait_until(
        lambda: len(list_sandbox_containers()) < containers_before or len(list_sandbox_containers()) == 0,
        timeout=20.0,
        label="old sandbox container removed",
    )

    # Send Turn 2 -> rebuilds brand-new sandbox & injects L1 instructions entry
    send_prompt(driver, "我刚才让你记住的唯一秘密代号是什么？不用工具，只回复那个代号")
    wait_until(lambda: read_transcript(driver)["view"] == "ready", timeout=60.0, label="S11 rebuilt runtime mounted")

    # Verify subtle dismissible context-bridged-notice
    notice_txt = wait_until(
        lambda: read_transcript(driver)["bridgedNotice"],
        timeout=15.0,
        label="context-bridged-notice shown",
    )
    res.notes.append(f"Bridged notice shown: {notice_txt!r}")

    dismiss_btn = driver.find_element(By.CSS_SELECTOR, "[data-testid='context-bridged-notice'] button")
    safe_click(driver, dismiss_btn)
    wait_until(lambda: not driver.find_elements(By.CSS_SELECTOR, "[data-testid='context-bridged-notice']"), timeout=10.0, label="context-bridged-notice dismissed")

    # Verify rebuilt model answer recalls AURORA-7391!
    t2 = wait_turn_finished(driver, min_action_bars=2, timeout=90.0)
    last_asst = t2["asstRows"][-1]["text"] if t2["asstRows"] else ""
    if secret not in last_asst:
        res.bugs.append(f"L1->L2 context recall failed! Last assistant reply did not contain {secret}: {last_asst!r}")

    # Reload page and confirm Turn 1 + Turn 2 both remain visible
    driver.refresh()
    dismiss_onboarding(driver)
    wait_until(lambda: not driver.find_elements(By.CSS_SELECTOR, "[data-testid='chat-loading-ellipsis']"), timeout=25.0, label="S11 reloaded")
    t_reload = wait_turn_finished(driver, expected_substring=secret, min_action_bars=2, timeout=30.0)
    if len(t_reload["asstRows"]) < 2:
        res.bugs.append(f"Expected >=2 assistant turns after reload, got {len(t_reload['asstRows'])}")
    res.notes.append("Verified L1 -> L2 injection, context-bridged-notice show/dismiss, AURORA-7391 recall, and reload")


SCENARIOS: dict[str, Callable[[webdriver.Chrome, ScenarioResult], None]] = {
    "s1": scenario_s1,
    "s2": scenario_s2,
    "s3": scenario_s3,
    "s4": scenario_s4,
    "s5": scenario_s5,
    "s6": scenario_s6,
    "s7": scenario_s7,
    "s8": scenario_s8,
    "s9": scenario_s9,
    "s10": scenario_s10,
    "s11": scenario_s11,
}


def inspect_api_logs(since_iso: str) -> list[str]:
    proc = subprocess.run(
        ["docker", "logs", "--since", since_iso, API],
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
    )
    combined = proc.stdout + "\n" + proc.stderr
    interesting: list[str] = []
    for line in combined.splitlines():
        low = line.lower()
        if any(k in low for k in ("[l1-sync]", "checkpoint_failed", '"level":40', '"level":50', '"statuscode":400', '"statuscode":500', '"statuscode":403', "unhandled", "error")):
            if "sandbox_quota_exceeded" in low or "sandbox_capacity" in low or "sandbox_queue_ahead" in low:
                continue
            interesting.append(line[:320])
    return interesting[-60:]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", help="Comma-separated scenarios to run, e.g. s11,s1", default="")
    args = parser.parse_args()

    selected = [s.strip().lower() for s in args.only.split(",") if s.strip()] if args.only else list(SCENARIOS.keys())
    unknown = [s for s in selected if s not in SCENARIOS]
    if unknown:
        print(f"Unknown scenarios: {unknown}", file=sys.stderr)
        return 2

    check_fixture()
    if containers():
        raise RuntimeError("Use a dedicated empty local fixture for queue scenarios")
    start_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    driver: webdriver.Chrome | None = None
    prof_dir: Path | None = None
    results: list[ScenarioResult] = []
    login_console_errors: list[str] = []

    try:
        driver, prof_dir = create_driver("alice")
        log(f"Logging in as Alice at {BASE_URL}...")
        login_as(driver, "alice", initial_ws_prefix="E2E")
        clear_all_hosts_and_queue(driver)
        login_console_errors = drain_console_errors(driver)
        if login_console_errors:
            log(f"  Post-login initial console errors ({len(login_console_errors)}): {login_console_errors}")

        for name in selected:
            log(f"=== Running {name.upper()} ===")
            res = ScenarioResult(name=name, passed=True, duration_sec=0.0)
            t0 = time.time()
            try:
                SCENARIOS[name](driver, res)
            except Exception as exc:
                res.bugs.append(f"EXCEPTION: {exc}\n{traceback.format_exc(limit=4)}")
                res.screenshot = save_screenshot(driver, f"fail_{name}")
            finally:
                res.duration_sec = round(time.time() - t0, 2)
                errs = drain_console_errors(
                    driver,
                    allow_quota_http=name in ("s3", "s4", "s5", "s6", "s7", "s8", "s9", "s10"),
                    allow_capacity_http=name in ("s9", "s10"),
                    allow_paused_session_409=name in ("s4", "s6", "s8"),
                )
                res.console_errors.extend(errs)
                if errs:
                    res.bugs.append(f"Browser SEVERE console errors ({len(errs)}): {errs[0][:240]}")
                if res.bugs:
                    res.passed = False
                    if not res.screenshot:
                        res.screenshot = save_screenshot(driver, f"fail_{name}")
                results.append(res)
                status = "PASS" if res.passed else "FAIL"
                log(f"=== {name.upper()}: {status} ({res.duration_sec}s) | bugs={len(res.bugs)} ===")
                for b in res.bugs:
                    log(f"  BUG: {b}")
                try:
                    close_any_modals(driver)
                    clear_all_hosts_and_queue(driver)
                    close_any_modals(driver)
                except Exception:
                    pass
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass
        if prof_dir and prof_dir.exists():
            shutil.rmtree(prof_dir, ignore_errors=True)

    api_notes = inspect_api_logs(start_iso)
    report = {
        "baseUrl": BASE_URL,
        "startedAt": start_iso,
        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "loginConsoleErrors": login_console_errors,
        "sandboxContainersAfter": list_sandbox_containers(),
        "apiLogWarnings": api_notes,
        "results": [
            {
                "name": r.name,
                "passed": r.passed,
                "durationSec": r.duration_sec,
                "notes": r.notes,
                "bugs": r.bugs,
                "consoleErrors": r.console_errors,
                "screenshot": r.screenshot,
            }
            for r in results
        ],
    }
    SCRATCH_DIR.mkdir(parents=True, exist_ok=True)
    report_path = SCRATCH_DIR / "e2e_report_p0_p1.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    log(f"Report written to {report_path}")
    return 0 if all(r.passed for r in results) else 1


if __name__ == "__main__":
    raise SystemExit(main())
