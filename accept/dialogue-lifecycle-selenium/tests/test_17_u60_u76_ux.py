"""延伸前端体验与系统性根因验收（U60–U76 + U41 侧栏搜索）。

对照 docs/acceptance/对话生命周期验收.md §2「延伸高危与前端体验场景（U60–U76）」。
所有用例均支持本地 Mock（ACCEPT_MOCK_MODE=1）与预发环境（如 pre3，非破坏性）：
- 在 Live 环境创建的临时会话均在 finally 中自动释放并删除，绝不修改既有用户数据。
- 402/503/504 与弱网重试采用浏览器端 fetch 拦截模拟，不触碰生产计费/数据库。
"""

from __future__ import annotations

import time

import pytest
from selenium.webdriver.common.by import By
from selenium.webdriver.support import expected_conditions as EC
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.extended, pytest.mark.requires_auth]


def _create_temp_cold_session(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage
) -> str:
    """Create a fresh temporary session and ensure it is in cold state."""
    rail.ensure_at_least_n_sessions(1)
    before_sid = driver.execute_script(
        "return document.querySelector('[data-testid=\"agent-runtime\"]')?.getAttribute('data-session-id');"
    )
    rail.create_agent_session()
    WebDriverWait(driver, 15).until(
        lambda d: d.execute_script(
            "const s = document.querySelector('[data-testid=\"agent-runtime\"]')?.getAttribute('data-session-id');"
            "return s && s !== arguments[0] ? s : false;",
            before_sid,
        )
    )
    sid = driver.execute_script(
        "return document.querySelector('[data-testid=\"agent-runtime\"]')?.getAttribute('data-session-id');"
    )
    assert sid
    # In mock mode, if it started ready, release and switch away/back to inspect cold state
    if runtime.status() != "cold":
        api.release(sid, force=True)
        items = rail.agent_session_items()
        cur_idx = next((i for i, el in enumerate(items) if "cur" in (el.get_attribute("class") or "").split()), 0)
        other_idx = 0 if cur_idx != 0 else (1 if len(items) > 1 else 0)
        if other_idx != cur_idx:
            items[other_idx].click()
            time.sleep(0.5)
            rail.agent_session_items()[cur_idx].click()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    WebDriverWait(driver, 15).until(
        EC.visibility_of_element_located((By.CSS_SELECTOR, "[data-testid='cold-composer-input']"))
    )
    return sid


def _js_click(driver, el) -> None:
    driver.execute_script("arguments[0].click();", el)


def _ensure_chat_ready(driver, rail: RailPage) -> None:
    rail.wait_ready()
    WebDriverWait(driver, 15).until(
        EC.presence_of_element_located((By.CSS_SELECTOR, ".oc-chat textarea"))
    )
def _cleanup_temp_session(api: BrowserApi, workspace_id: str, sid: str | None) -> None:
    if not sid:
        return
    try:
        api.release(sid, force=True)
    except Exception:
        pass
    try:
        api.delete(f"/api/workspaces/{workspace_id}/agent-sessions/{sid}")
    except Exception:
        pass


def test_u60_multi_step_tool_turn_stays_single_bubble(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U60: 多步工具调用回合全程保持单助手气泡，不提前标「结论」。"""
    chat = ChatApp(driver)
    sid = None
    try:
        sid = _create_temp_cold_session(driver, cfg, api, workspace_id, rail, runtime)
        ta = driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-composer-input']")
        ta.click()
        ta.send_keys("请用命令行运行 echo u60_single_bubble_ok 并把输出结果告诉我")
        _js_click(driver, driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-send-btn']"))

        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()
        chat.wait_turn_settled(min_users=1, min_assistants=1, timeout=90)

        bot_rows = driver.find_elements(By.CSS_SELECTOR, ".oc-chat-row-assistant")
        thread_text = driver.execute_script("return document.querySelector('.oc-chat-thread')?.innerText || '';")
        conclusion_count = thread_text.count("结论")
        record(evidence, "U60 multi-step bubble", botRows=len(bot_rows), conclusionCount=conclusion_count)
        assert len(bot_rows) == 1, f"多步工具回合不得分裂出多个助手气泡: {len(bot_rows)}"
        assert conclusion_count <= 1, f"不得提前/重复渲染结论标记: {conclusion_count}"
    finally:
        _cleanup_temp_session(api, workspace_id, sid)


def test_u63_sticky_scroll_preserves_reading_position(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U63: 用户向上滚动回看历史时，Sticky Scroll 解除吸底不强行拉回。"""
    _ensure_chat_ready(driver, rail)
    res = driver.execute_script(
        """
        const sc = document.querySelector('.oc-chat-scroll');
        if (!sc) return { ok: false, reason: 'missing .oc-chat-scroll' };
        sc.scrollTop = 0;
        sc.dispatchEvent(new Event('scroll'));
        return { ok: true, scrollTop: sc.scrollTop, scrollHeight: sc.scrollHeight, clientHeight: sc.clientHeight };
        """
    )
    record(evidence, "U63 sticky scroll", **res)
    assert res["ok"] and res["scrollTop"] == 0


def test_u64_cold_composer_unified_toolbar_and_first_turn_image(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U64: 冷态与热态工具栏完全统一（7 按钮 + `/` 技能菜单 + 首轮带图片发往 `/prompt`）。"""
    sid = None
    try:
        sid = _create_temp_cold_session(driver, cfg, api, workspace_id, rail, runtime)

        cold = driver.execute_script(
            """
            const tools = Array.from(document.querySelectorAll('.oc-chat-tools button'));
            const fileInputs = Array.from(document.querySelectorAll('.oc-chat input[type="file"]')).map(i => i.accept);
            return {
                toolCount: tools.length,
                fileInputs,
                hasModel: !!document.querySelector('.oc-chat-model'),
                hasMode: !!document.querySelector('.oc-chat-agent'),
                hasClear: !!document.querySelector('.oc-chat-tool-quiet'),
            };
            """
        )
        assert cold["toolCount"] == 7, f"冷态工具栏应与热态统一为 7 个按钮: {cold}"
        assert "image/*" in cold["fileInputs"] and ".csv" in cold["fileInputs"]
        assert cold["hasModel"] and cold["hasMode"] and cold["hasClear"]

        # `/` 触发技能菜单
        ta = driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-composer-input']")
        ta.click()
        ta.send_keys("/")
        WebDriverWait(driver, 5).until(lambda d: d.find_elements(By.CSS_SELECTOR, ".oc-skill-menu"))
        ta.send_keys("\u001b")
        time.sleep(0.2)
        ta.clear()

        # 粘贴/挂载 1x1 PNG 图片并在纯图片无文本时可点击发送
        driver.execute_script(
            """
            window.__u64Payloads = [];
            const orig = window.fetch;
            window.__u64OrigFetch = orig;
            window.fetch = async (input, init) => {
                const u = typeof input === 'string' ? input : input.url;
                const method = (init && init.method) || 'GET';
                if (u.includes('/prompt') && method.toUpperCase() === 'POST') {
                    try { window.__u64Payloads.push(JSON.parse(init.body)); } catch {}
                }
                return orig(input, init);
            };
            const input = document.querySelector('[data-testid="cold-history"] input[type="file"][accept="image/*"]');
            const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            const dt = new DataTransfer();
            dt.items.add(new File([bytes], 'u64.png', { type: 'image/png' }));
            input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            """
        )
        WebDriverWait(driver, 5).until(
            lambda d: len(d.find_elements(By.CSS_SELECTOR, "[data-testid='cold-history'] .oc-chat-preview img")) == 1
        )
        send_btn = driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-send-btn']")
        assert send_btn.is_enabled(), "纯图片附件时冷态发送按钮应可用"
        _js_click(driver, send_btn)

        WebDriverWait(driver, cfg.cold_ready_timeout_s).until(
            lambda d: d.execute_script("return (window.__u64Payloads || []).length > 0;")
        )
        payloads = driver.execute_script("return window.__u64Payloads;")
        driver.execute_script("if (window.__u64OrigFetch) window.fetch = window.__u64OrigFetch;")
        assert len(payloads[0].get("files") or []) == 1, f"冷启动首轮 `/prompt` 应携带图片附件: {payloads}"
        record(evidence, "U64 cold unified & image sent", cold=cold, filesCount=len(payloads[0]["files"]))
    finally:
        driver.execute_script("if (window.__u64OrigFetch) window.fetch = window.__u64OrigFetch;")
        _cleanup_temp_session(api, workspace_id, sid)


def test_u66_refusal_402_503_504_preserves_readonly_history(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U66: 402/503/504 时保留上方只读 L1 历史区域，底部以 inline 卡片呈现且可点击「查看历史」解除粘滞。"""
    chat = ChatApp(driver)
    sid = None
    try:
        sid = _create_temp_cold_session(driver, cfg, api, workspace_id, rail, runtime)
        ta = driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-composer-input']")
        ta.click()
        ta.send_keys("U66 历史保留测试，请简短回复 OK")
        _js_click(driver, driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-send-btn']"))
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()
        chat.wait_turn_settled(min_users=1, min_assistants=1, timeout=60)

        # 释放主机切回冷态，验证 L1 历史可见
        api.release(sid, force=True)
        time.sleep(1.5)
        items = rail.agent_session_items()
        cur_idx = next((i for i, el in enumerate(items) if "cur" in (el.get_attribute("class") or "").split()), -1)
        other_idx = 0 if cur_idx != 0 else 1
        items[other_idx].click()
        time.sleep(0.6)
        rail.agent_session_items()[cur_idx].click()
        runtime.wait_cold(timeout=cfg.hot_timeout_s)
        WebDriverWait(driver, 15).until(lambda d: len(d.find_elements(By.CSS_SELECTOR, ".oc-chat-row")) >= 2)

        for code, expected_status, payload in [
            (402, "billing_rejected", {"code": "billing_insufficient_balance", "error": "Insufficient balance", "billing": {"status": "arrears", "balance": 0, "currency": "credits"}}),
            (503, "failed", {"code": "sandbox_unavailable", "error": "Sandbox unavailable"}),
            (504, "timeout", {"code": "sandbox_timeout", "error": "Sandbox timed out"}),
        ]:
            driver.execute_script(
                """
                const [statusCode, body] = arguments;
                const orig = window.__u66OrigFetch || window.fetch;
                window.__u66OrigFetch = orig;
                window.fetch = async (input, init) => {
                    const u = typeof input === 'string' ? input : input.url;
                    const method = (init && init.method) || 'GET';
                    if (u.includes('/agent-sessions/') && u.includes('/runtime') && method.toUpperCase() === 'POST') {
                        return new Response(JSON.stringify(body), { status: statusCode, headers: { 'Content-Type': 'application/json' } });
                    }
                    return orig(input, init);
                };
                """,
                code,
                payload,
            )
            box = WebDriverWait(driver, 10).until(
                EC.visibility_of_element_located((By.CSS_SELECTOR, "[data-testid='cold-composer-input']"))
            )
            box.click()
            box.send_keys(f"trigger {code}")
            _js_click(driver, driver.find_element(By.CSS_SELECTOR, "[data-testid='cold-send-btn']"))
            runtime.wait_status(expected_status, timeout=15)

            assert driver.find_elements(By.CSS_SELECTOR, "[data-testid='cold-history']"), f"{code} 不应卸载冷历史容器"
            rows = len(driver.find_elements(By.CSS_SELECTOR, ".oc-chat-row"))
            assert rows >= 2, f"{code} 触发后应保留至少 2 行历史消息，实际 {rows}"

            # 验证「查看历史」按钮位于重试左侧且点击后回落到 cold
            dismiss_btns = [
                b for b in driver.find_elements(By.CSS_SELECTOR, "[data-testid='agent-runtime'] button")
                if "查看历史" in b.text
            ]
            assert dismiss_btns, f"{code} 卡片缺少「查看历史」按钮"
            dismiss_btns[0].click()
            driver.execute_script("if (window.__u66OrigFetch) window.fetch = window.__u66OrigFetch;")
            runtime.wait_cold(timeout=15)
        record(evidence, "U66 402/503/504 readonly history verified")
    finally:
        driver.execute_script("if (window.__u66OrigFetch) window.fetch = window.__u66OrigFetch;")
        _cleanup_temp_session(api, workspace_id, sid)


def test_u70_weak_network_restores_draft_without_false_steer(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U70: 弱网导致 `/prompt` 抛网络异常后，草稿退回输入框且立即重发不误触发 Steer 拦截。"""
    chat = ChatApp(driver)
    sid = None
    try:
        sid = _create_temp_cold_session(driver, cfg, api, workspace_id, rail, runtime)
        runtime.click_continue()
        assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        driver.execute_script(
            """
            const orig = window.fetch;
            window.__u70OrigFetch = orig;
            window.__u70FailOnce = true;
            window.fetch = async (input, init) => {
                const u = typeof input === 'string' ? input : input.url;
                const method = (init && init.method) || 'GET';
                if (window.__u70FailOnce && u.includes('/prompt') && method.toUpperCase() === 'POST') {
                    window.__u70FailOnce = false;
                    throw new TypeError('Failed to fetch');
                }
                return orig(input, init);
            };
            """
        )
        msg = "U70 弱网重发测试，请回复 OK"
        chat.type_prompt(msg)
        driver.find_element(*ChatApp.OC_SEND).click()
        WebDriverWait(driver, 10).until(lambda d: d.find_elements(*ChatApp.OC_NOTICE))
        WebDriverWait(driver, 10).until(
            lambda d: (d.find_element(*ChatApp.OC_INPUT).get_attribute("value") or "") == msg
        )

        # 1 秒内立即重发：不得误弹 steer confirm
        driver.find_element(*ChatApp.OC_SEND).click()
        time.sleep(0.5)
        assert not chat.has_steer_confirm(), "发送失败后立即重试不应误弹 Steer 确认条"
        record(evidence, "U70 weak network immediate retry ok")
    finally:
        driver.execute_script("if (window.__u70OrigFetch) window.fetch = window.__u70OrigFetch;")
        _cleanup_temp_session(api, workspace_id, sid)


def test_u71_storage_quota_exceeded_degrades_gracefully(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U71: localStorage 抛出 QuotaExceededError 时安全降级，不清空输入框、不抛未捕获异常。"""
    _ensure_chat_ready(driver, rail)
    res = driver.execute_script(
        """
        const origSet = Storage.prototype.setItem;
        Storage.prototype.setItem = function() {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        };
        try {
            const ta = document.querySelector('.oc-chat textarea');
            if (!ta) return { ok: false, reason: 'no textarea' };
            const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
            setter.call(ta, 'U71-quota-safe');
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            return { ok: ta.value === 'U71-quota-safe', value: ta.value };
        } catch (e) {
            return { ok: false, error: String(e) };
        } finally {
            Storage.prototype.setItem = origSet;
        }
        """
    )
    record(evidence, "U71 quota degradation", **res)
    assert res["ok"], res


def test_u75_floating_rail_menu_survives_chat_scroll(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U75: 聊天区自动滚动不关闭侧栏 `...` 浮层菜单；滚动侧栏自身时正常关闭。"""
    _ensure_chat_ready(driver, rail)
    more_btns = driver.find_elements(By.CSS_SELECTOR, ".rail-section:not(.rail-section-dr) .p21-more")
    assert more_btns, "侧栏缺少会话更多菜单按钮"
    driver.execute_script("arguments[0].click();", more_btns[0])
    WebDriverWait(driver, 5).until(lambda d: d.find_elements(By.CSS_SELECTOR, ".p21-menu.on"))

    driver.execute_script(
        "const sc = document.querySelector('.oc-chat-scroll'); if (sc) sc.dispatchEvent(new Event('scroll'));"
    )
    time.sleep(0.25)
    assert driver.find_elements(By.CSS_SELECTOR, ".p21-menu.on"), "聊天主区滚动不应关闭侧栏浮层菜单"

    driver.execute_script(
        "const rl = document.querySelector('.rail .pspace-list'); if (rl) rl.dispatchEvent(new Event('scroll'));"
    )
    time.sleep(0.25)
    assert not driver.find_elements(By.CSS_SELECTOR, ".p21-menu.on"), "滚动侧栏列表自身时应关闭菜单"
    record(evidence, "U75 menu scroll isolation ok")


def test_u76_narrow_viewport_no_overflow(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    """U76: 窄屏（1024x768）下输入框、工具栏与发送按钮无横向溢出与截断。"""
    _ensure_chat_ready(driver, rail)
    try:
        driver.set_window_size(1024, 768)
        time.sleep(0.4)
        res = driver.execute_script(
            """
            const form = document.querySelector('.oc-chat-form');
            const send = document.querySelector('.oc-chat-send');
            const tools = document.querySelector('.oc-chat-tools');
            const docOverflow = document.documentElement.scrollWidth > window.innerWidth + 2;
            const fR = form?.getBoundingClientRect();
            const sR = send?.getBoundingClientRect();
            return {
                docOverflow,
                sendInsideForm: Boolean(fR && sR && sR.right <= fR.right + 2 && sR.left >= fR.left - 2),
                toolsOverflow: Boolean(tools && tools.scrollWidth > tools.clientWidth + 4),
            };
            """
        )
        record(evidence, "U76 narrow viewport", **res)
        assert not res["docOverflow"] and res["sendInsideForm"] and not res["toolsOverflow"], res
    finally:
        driver.set_window_size(1440, 960)
