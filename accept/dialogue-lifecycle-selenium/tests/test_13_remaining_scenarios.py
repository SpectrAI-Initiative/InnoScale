"""剩余待补生命周期场景（U34–U36、U41、U43、U46–U51、U53、U55、U58）。

对照 docs/对话生命周期验收.md §2 / §3：
- 依赖 Mock 控制面（ACCEPT_MOCK_MODE=1）制造可控状态的用例，在 Live 栈上记 SKIP（未执行）；
- U35（浏览器离线）、U36（同会话双标签）、U43（切换工作区）、U49（图片附件）、U51（草稿隔离）不依赖 Mock 控制动作，Live 亦可运行。
"""

from __future__ import annotations

import base64
import time
from pathlib import Path

import pytest
from selenium.common.exceptions import StaleElementReferenceException
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.remaining, pytest.mark.requires_auth]

TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="


def _need_mock(cfg: AcceptConfig, what: str) -> None:
    if not cfg.mock_mode:
        pytest.skip(f"未执行：{what} 需要 Mock 控制面（ACCEPT_MOCK_MODE=1）制造该状态")


def _ready_fresh(
    cfg: AcceptConfig,
    api: BrowserApi,
    workspace_id: str,
    rail: RailPage,
    runtime: RuntimePage,
    chat: ChatApp,
) -> tuple[str, str]:
    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    oc = api.runtime_get(workspace_id, sid).body["opencodeSessionId"]
    chat.wait_mounted()
    return sid, oc


def _set_composer_js(driver, text: str) -> None:
    box = WebDriverWait(driver, 15).until(lambda d: d.find_element(*ChatApp.OC_INPUT))
    driver.execute_script(
        """
        const el = arguments[0], val = arguments[1];
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        """,
        box,
        text,
    )


def _composer_value(driver) -> str:
    els = driver.find_elements(*ChatApp.OC_INPUT)
    return (els[0].get_attribute("value") or "") if els else ""


def _click_billing_retry(driver) -> None:
    card = WebDriverWait(driver, 15).until(lambda d: d.find_element(*RuntimePage.CARD))
    buttons = card.find_elements(By.TAG_NAME, "button")
    assert buttons, "计费卡片缺少重试按钮"
    driver.execute_script("arguments[0].click()", buttons[-1])


def test_u34_sleep_resume_rechecks_and_reconciles(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U34（sleep/visibilitychange 模拟恢复与 force_cold）")
    chat = ChatApp(driver)
    sid, oc = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("请记住口令 SLEEP-34-KEEP")

    # 模拟电脑后台期间新产生了另一条回复（或切回前台时重查）
    tab1 = driver.current_window_handle
    driver.switch_to.new_window("tab")
    try:
        driver.get(f"{cfg.base_url}/api/agent-runtime/config")
        assert api.mock_control("force_cold", sessionId=sid, reason="idle_ttl").ok
    finally:
        driver.close()
        driver.switch_to.window(tab1)

    # 切回原标签页并触发 visibilitychange（visible）与 focus，应在数秒内重查变成 cold
    driver.execute_script(
        """
        try { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' }); } catch {}
        document.dispatchEvent(new Event('visibilitychange'));
        window.dispatchEvent(new Event('focus'));
        """
    )
    started = time.monotonic()
    runtime.wait_status("cold", timeout=15)
    chat.wait_cold_echo(timeout=15)
    record(evidence, "U34 visibilitychange detected cold", elapsedMs=round((time.monotonic() - started) * 1000))
    assert any("SLEEP-34-KEEP" in u for u in chat.user_bubbles())

    # 再续接：仍记得口令且无重复气泡
    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    follow = chat.send_and_wait("口令是什么？")
    assert "SLEEP-34-KEEP" in follow.assistant
    assert sum("SLEEP-34-KEEP" in u for u in chat.user_bubbles()) == 1
    assert oc


def test_u35_browser_offline_keeps_draft_and_recovers_online(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    offline_text = "OFFLINE-DRAFT-35 断网期间保留的输入"

    driver.execute_cdp_cmd("Network.enable", {})
    try:
        driver.execute_cdp_cmd(
            "Network.emulateNetworkConditions",
            {"offline": True, "latency": 0, "downloadThroughput": 0, "uploadThroughput": 0},
        )
        driver.execute_script("window.dispatchEvent(new Event('offline'));")

        WebDriverWait(driver, 15).until(
            lambda d: d.find_elements(By.CSS_SELECTOR, "[data-testid='agent-connection-banner'][data-reason='offline']")
        )
        chat.type_prompt(offline_text)
        driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))

        # 发送被断网拒绝后，提示横幅可见且文字还回输入框不丢失
        WebDriverWait(driver, 15).until(lambda d: d.find_elements(*ChatApp.OC_NOTICE))
        WebDriverWait(driver, 10).until(lambda d: _composer_value(d) == offline_text)
        record(evidence, "U35 offline kept draft", notice=driver.find_element(*ChatApp.OC_NOTICE).text)
    finally:
        driver.execute_cdp_cmd(
            "Network.emulateNetworkConditions",
            {"offline": False, "latency": 0, "downloadThroughput": -1, "uploadThroughput": -1},
        )
        driver.execute_cdp_cmd("Network.disable", {})
        driver.execute_script("window.dispatchEvent(new Event('online'));")

    WebDriverWait(driver, 15).until(
        lambda d: not d.find_elements(By.CSS_SELECTOR, "[data-testid='agent-connection-banner'][data-reason='offline']")
    )
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    before_u = len(chat.user_bubbles())
    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))
    turn = chat.wait_turn_settled(min_users=before_u + 1, min_assistants=1, timeout=60)
    assert any("OFFLINE-DRAFT-35" in u for u in chat.user_bubbles())
    assert turn.strip()
    assert sid


def test_u36_same_session_two_tabs_converge_order(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    sid, oc_before = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    tab_a = driver.current_window_handle

    driver.switch_to.new_window("tab")
    tab_b = driver.current_window_handle
    try:
        driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
        rail.wait_ready()
        runtime.wait_present(session_id=sid)
        assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
        chat.wait_mounted()

        # Tab A 发第一句，Tab B 应通过轮询/SSE收敛看到相同回合
        driver.switch_to.window(tab_a)
        chat.send_and_wait("TAB-A-MSG-36")

        driver.switch_to.window(tab_b)
        WebDriverWait(driver, 20).until(lambda d: "TAB-A-MSG-36" in " ".join(chat.user_bubbles()))
        chat.wait_turn_settled(min_users=1, min_assistants=1, timeout=20)

        # Tab B 发第二句，Tab A 也应收敛看到一致的 4 条交替顺序
        chat.send_and_wait("TAB-B-MSG-36")
        order_b = chat.all_messages_in_order()

        driver.switch_to.window(tab_a)
        WebDriverWait(driver, 20).until(lambda d: len(chat.assistant_bubbles()) >= 2 and "TAB-B-MSG-36" in " ".join(chat.user_bubbles()))
        chat.wait_turn_settled(min_users=2, min_assistants=2, timeout=20)
        order_a = chat.all_messages_in_order()

        record(evidence, "U36 tab orders", rolesA=[r for r, _ in order_a], rolesB=[r for r, _ in order_b])
        assert [r for r, _ in order_a] == ["user", "assistant", "user", "assistant"]
        assert [r for r, _ in order_b] == ["user", "assistant", "user", "assistant"]
        assert [t for _, t in order_a] == [t for _, t in order_b]
        assert api.runtime_get(workspace_id, sid).body["opencodeSessionId"] == oc_before
    finally:
        if driver.current_window_handle != tab_a:
            driver.close()
        driver.switch_to.window(tab_a)


def test_u41_many_sessions_55_rail_renders_and_active_visible(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U41（seed_sessions 注入 55 条会话）")
    res = api.mock_control("seed_sessions", count=55, workspaceId=workspace_id)
    assert res.ok
    t0 = time.monotonic()
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 25).until(lambda d: rail.agent_session_count() == 55)
    hydrate_ms = round((time.monotonic() - t0) * 1000)

    items = rail.agent_session_items()
    assert len(items) == 55
    # 选中最末一条并验证可滚动定位与正常展示冷态；再切回第 1 条
    driver.execute_script("arguments[0].scrollIntoView({block:'center'}); arguments[0].click();", items[-1])
    runtime.wait_present(session_id="ses_bulk_55")
    assert runtime.status() == "cold"

    items = rail.agent_session_items()
    driver.execute_script("arguments[0].scrollIntoView({block:'center'}); arguments[0].click();", items[0])
    runtime.wait_present(session_id="ses_bulk_1")
    active = rail.active_agent_session_name()
    assert active == "Batch Session 1"

    # 关键词过滤 55 条会话，再点清除恢复全部
    search = WebDriverWait(driver, 10).until(
        lambda d: d.find_element(By.CSS_SELECTOR, "[data-testid='rail-session-search']")
    )
    search.click()
    search.send_keys("Session 55")
    WebDriverWait(driver, 10).until(lambda d: rail.agent_session_count() == 1)
    assert rail.agent_session_names() == ["Batch Session 55"]

    driver.find_element(By.CSS_SELECTOR, "[data-testid='rail-session-search-clear']").click()
    WebDriverWait(driver, 10).until(lambda d: rail.agent_session_count() == 55)

    # 重命名第 55 条，刷新等待服务端列表返回后可通过侧栏搜索秒级定位，且 Deep Research 分区不被挤出首屏
    ren = api.rename_session(workspace_id, "ses_bulk_55", "Pinned Top 55")
    assert ren.ok, ren.text
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 25).until(lambda d: "Pinned Top 55" in rail.agent_session_names())
    search2 = WebDriverWait(driver, 10).until(
        lambda d: d.find_element(By.CSS_SELECTOR, "[data-testid='rail-session-search']")
    )
    search2.click()
    search2.send_keys("Pinned Top 55")
    WebDriverWait(driver, 10).until(lambda d: rail.agent_session_count() == 1)
    assert rail.agent_session_names() == ["Pinned Top 55"]
    dr_visible = driver.execute_script(
        "const r = document.querySelector('.rail')?.getBoundingClientRect();"
        "const d = document.querySelector('.rail-section-dr')?.getBoundingClientRect();"
        "return Boolean(r && d && d.top < r.bottom);"
    )
    assert dr_visible, "55+ 会话时 Deep Research 分区不应被挤出侧栏可视区"
    record(evidence, "U41 55 sessions", count=55, hydrateMs=hydrate_ms, active=active, drVisible=dr_visible)


def test_u43_workspace_switch_isolates_rail_and_chat(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    sid1, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("WS1-ONLY-43")

    created_ws = api.post("/api/workspaces", {"name": "实验空间二-43", "folderPath": "/data/workspaces/ws-two-43"})
    assert created_ws.ok, f"创建第二个工作区失败: {created_ws.status} {created_ws.text}"
    ws2 = created_ws.body["id"]

    # Mock 或新工作区可能尚无会话，确保有专属会话
    ses2 = api.create_session(ws2, name="WS2专属对话")
    assert ses2.ok
    sid2 = ses2.body["session"]["id"]

    driver.get(f"{cfg.base_url}/workspace/{ws2}")
    rail.wait_ready()
    WebDriverWait(driver, 15).until(lambda d: "WS2专属对话" in rail.agent_session_names())
    assert "WS1-ONLY-43" not in driver.page_source
    runtime.wait_present(session_id=sid2)
    if runtime.status() == "cold":
        runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    chat.send_and_wait("WS2-ONLY-43")
    assert "WS1-ONLY-43" not in " ".join(chat.user_bubbles())

    # 切回原工作区：WS1 对话与列表完全保留、不混入 WS2 内容
    driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
    rail.wait_ready()
    rail.select_agent_session_by_name(next(s["name"] for s in api.sessions(workspace_id).body["sessions"] if s["id"] == sid1))
    runtime.wait_present(session_id=sid1)
    assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=15)
    users_ws1 = chat.user_bubbles()
    record(evidence, "U43 workspace switch", ws2=ws2, usersWs1=users_ws1)
    assert any("WS1-ONLY-43" in u for u in users_ws1)
    assert "WS2-ONLY-43" not in " ".join(users_ws1)
    assert "WS2专属对话" not in rail.agent_session_names()


def test_u46_mid_session_admin_suspension_shows_billing_card(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U46（suspend_session 模拟在线被停用）")
    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("SUSPEND-46-HIST 停用前已完成的对话")

    assert api.mock_control("suspend_session", sessionId=sid).ok
    # 聊天轮询撞到 402 → gateway-watch 触发重查 → 计费停用卡替换聊天气泡区
    runtime.wait_billing(timeout=20)
    assert runtime.has_billing_card()
    assert not runtime.has_chat_surface()
    record(evidence, "U46 billing card", cardText=driver.find_element(*RuntimePage.CARD).text[:200])

    # 解除（Mock 中点重试即象征已处理并恢复）：历史仍在
    _click_billing_retry(driver)
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    chat.wait_messages_loaded(at_least_user=1, timeout=15)
    assert any("SUSPEND-46-HIST" in u for u in chat.user_bubbles())


def test_u47_mid_session_balance_exhausted_blocks_next_turn_with_402(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U47（exhaust_billing 模拟生成中/回合间额度耗尽）")
    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("BEFORE-EXHAUST-47 第一回合正常完成")

    draft = "EXHAUST-47-DRAFT 额度耗尽时没发出的提问"
    key = f"innoscale:chat-draft:{sid}"
    chat.type_prompt(draft)
    WebDriverWait(driver, 5).until(lambda d: d.execute_script("return sessionStorage.getItem(arguments[0])", key) == draft)

    assert api.mock_control("exhaust_billing", exhausted=True).ok
    sends = driver.find_elements(*ChatApp.OC_SEND)
    if sends:
        driver.execute_script("arguments[0].click()", sends[0])

    runtime.wait_billing(timeout=20)
    assert runtime.has_billing_card()
    assert not runtime.has_chat_surface()
    assert driver.execute_script("return sessionStorage.getItem(arguments[0])", key) == draft

    # 补足额度后点击重试 → 回到对话，历史与草稿均在且可续发
    assert api.mock_control("exhaust_billing", exhausted=False).ok
    _click_billing_retry(driver)
    runtime.wait_present(session_id=sid)
    if runtime.status() == "cold":
        runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    WebDriverWait(driver, 10).until(lambda d: _composer_value(d) == draft)
    record(evidence, "U47 recovered after billing", draft=draft)


def test_u48_reply_usage_display_matches_tokens_and_credits_formula(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U48（Mock 原生回合固定可计算 token 与中断 token）")
    chat = ChatApp(driver)
    _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    # 1) 完整回合：Mock 为 input=12000, output=8000, cache.read=5000 → 1.0 算力（不含 cache）
    chat.send_and_wait("NORMAL-48 请给出分析")
    WebDriverWait(driver, 15).until(
        lambda d: any("1.0" in el.text for el in d.find_elements(By.CSS_SELECTOR, ".oc-chat-usage"))
    )

    # 2) 中断回合：Mock 为 input=2000, output=1500 → 0.2 算力
    chat.send_prompt("VERY_SLOW INTERRUPT-48 将在中途停止")
    chat.wait_streaming(timeout=10)
    WebDriverWait(driver, 15).until(
        lambda d: len(chat.assistant_bubbles()) >= 2 and "第1段" in chat.assistant_bubbles()[-1]
    )
    chat.stop_generation(timeout=20)

    WebDriverWait(driver, 15).until(lambda d: len(d.find_elements(By.CSS_SELECTOR, ".oc-chat-usage")) >= 2)
    usages = [el.text.strip() for el in driver.find_elements(By.CSS_SELECTOR, ".oc-chat-usage")]
    record(evidence, "U48 reply usages", usages=usages)
    assert any("1.0" in u for u in usages), f"完整回合应为 1.0 算力: {usages}"
    assert any("0.2" in u for u in usages), f"中断回合应为 0.2 算力: {usages}"


def test_u49_image_attachment_echoes_across_refresh_and_cold_open(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict, tmp_path: Path,
):
    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    img_path = tmp_path / "cell-u49.png"
    img_path.write_bytes(base64.b64decode(TINY_PNG_B64))

    file_input = driver.find_element(By.CSS_SELECTOR, "input.oc-chat-file-input")
    file_input.send_keys(str(img_path))
    WebDriverWait(driver, 10).until(lambda d: d.find_elements(By.CSS_SELECTOR, ".oc-chat-preview img"))

    before_u = len(chat.user_bubbles())
    chat.type_prompt("分析这张细胞图 IMG-49")
    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))
    chat.wait_turn_settled(min_users=before_u + 1, min_assistants=1, timeout=60)
    WebDriverWait(driver, 15).until(lambda d: d.find_elements(By.CSS_SELECTOR, "img.oc-chat-ask-image"))

    # 热刷新后用户附件图依然回显
    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    WebDriverWait(driver, 15).until(lambda d: d.find_elements(By.CSS_SELECTOR, "img.oc-chat-ask-image"))

    # 释放沙箱 → 冷打开 COS 回显依然看到附件图
    assert api.release(sid, force=cfg.force_release).ok
    driver.refresh()
    rail.wait_ready()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    chat.wait_cold_echo()
    cold_imgs = driver.find_elements(By.CSS_SELECTOR, "img.oc-chat-ask-image")
    record(evidence, "U49 attachment echo", coldImageCount=len(cold_imgs))
    assert len(cold_imgs) >= 1


def test_u50_large_paste_responsive_and_413_restores_input(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U50（Mock 对 >100k 文本返回 413）")
    chat = ChatApp(driver)
    _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    # 1) 输入 50,000 字保持响应，且出现 >=20k 长度建议条
    text_50k = "P50_" * 12_500
    _set_composer_js(driver, text_50k)
    assert len(_composer_value(driver)) == len(text_50k)
    hint_50k = WebDriverWait(driver, 10).until(
        lambda d: d.find_element(By.CSS_SELECTOR, "[data-testid='oc-length-hint']")
    )
    assert hint_50k.get_attribute("data-over-limit") == "false"

    # 2) 直接提交超限 105,000 字先显示超限红条，发送触发 413 并完整还原文本
    text_105k = "L105_" * 21_000
    _set_composer_js(driver, text_105k)
    assert (
        driver.find_element(By.CSS_SELECTOR, "[data-testid='oc-length-hint']").get_attribute("data-over-limit")
        == "true"
    )
    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))

    WebDriverWait(driver, 20).until(lambda d: d.find_elements(*ChatApp.OC_NOTICE))
    WebDriverWait(driver, 10).until(lambda d: len(_composer_value(d)) == len(text_105k))
    notice = driver.find_element(*ChatApp.OC_NOTICE).text.strip()
    assert len(chat.user_bubbles()) == 0

    # 3) 点击「转为文本附件」一键转存，不再触发 413 且消息带上文本附件徽标
    convert_btn = WebDriverWait(driver, 10).until(
        lambda d: d.find_element(By.CSS_SELECTOR, "[data-testid='oc-convert-attachment-btn']")
    )
    driver.execute_script("arguments[0].click()", convert_btn)
    WebDriverWait(driver, 10).until(lambda d: d.find_elements(By.CSS_SELECTOR, "[data-testid='oc-text-attachment']"))
    assert _composer_value(driver) == ""

    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))
    chat.wait_turn_settled(min_users=1, min_assistants=1, timeout=60)
    file_badges = driver.find_elements(By.CSS_SELECTOR, "[data-testid='oc-message-file']")
    assert file_badges, "转为文本附件发送后用户气泡应展示文本附件徽标"
    record(evidence, "U50 413 + convert attachment", notice=notice, fileBadge=file_badges[0].text.strip())


def test_u51_unsent_draft_isolated_per_session_and_survives_refresh(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    rail.ensure_at_least_n_sessions(2)
    rail.select_agent_session_by_index(0)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    sid_a = api.sessions(workspace_id).body["activeSessionId"]

    draft_a = "DRAFT-U51-ONLY-A 未发送草稿"
    chat.type_prompt(draft_a)

    # 切到会话 B：输入框不得出现 A 的草稿
    rail.select_agent_session_by_index(1)
    runtime.wait_present()
    if runtime.status() == "cold":
        runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    assert _composer_value(driver) == "", "会话 B 不应出现会话 A 的未发送草稿"

    # 切回会话 A 且刷新：草稿仍在；发送并刷新：草稿清空
    rail.select_agent_session_by_index(0)
    runtime.wait_present(session_id=sid_a)
    chat.wait_mounted()
    assert _composer_value(driver) == draft_a

    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid_a)
    chat.wait_mounted()
    assert _composer_value(driver) == draft_a

    if cfg.mock_mode:
        # 跨标签页实时同步 + 清空本地存储后从 COS L1 跨端恢复
        tab_a = driver.current_window_handle
        draft_b = "DRAFT-U51-FROM-TAB-B"
        driver.switch_to.new_window("tab")
        try:
            driver.get(cfg.base_url)
            rail.wait_ready()
            rail.wait_agent_sessions(2)
            if (api.sessions(workspace_id).body or {}).get("activeSessionId") != sid_a:
                rail.select_agent_session_by_index(0)
            runtime.wait_present(session_id=sid_a)
            chat.wait_mounted()
            WebDriverWait(driver, 10).until(lambda d: _composer_value(d) == draft_a)

            _set_composer_js(driver, draft_b)
            WebDriverWait(driver, 10).until(
                lambda d: ((api.get_session(workspace_id, sid_a).body or {}).get("session") or {}).get("draft")
                == draft_b
            )
            driver.close()
        finally:
            if driver.window_handles:
                driver.switch_to.window(tab_a)

        WebDriverWait(driver, 10).until(lambda d: _composer_value(d) == draft_b)

        # 清空当前浏览器的 localStorage & sessionStorage 草稿，刷新应从 COS 恢复
        driver.execute_script(
            "const k = arguments[0]; localStorage.removeItem(k); sessionStorage.removeItem(k);",
            f"innoscale:chat-draft:{sid_a}",
        )
        driver.refresh()
        rail.wait_ready()
        runtime.wait_present(session_id=sid_a)
        chat.wait_mounted()
        WebDriverWait(driver, 10).until(lambda d: _composer_value(d) == draft_b)

    before_u = len(chat.user_bubbles())
    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))
    chat.wait_turn_settled(min_users=before_u + 1, min_assistants=1, timeout=60)
    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid_a)
    chat.wait_mounted()
    record(evidence, "U51 draft after send and refresh", composer=_composer_value(driver))
    assert _composer_value(driver) == ""
    if cfg.mock_mode:
        assert not ((api.get_session(workspace_id, sid_a).body or {}).get("session") or {}).get("draft")


def test_u53_skill_param_dialog_cancel_and_refresh_no_half_state(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U53（set_skills 注入带参数技能）")
    skill = {
        "id": "sk_u53",
        "workspaceId": None,
        "name": "论文审稿",
        "slug": "paper-review",
        "description": "评审结构化摘要",
        "systemPrompt": "Review",
        "steps": None,
        "allowedTools": None,
        "parameters": [{"name": "topic", "label": "主题", "type": "string", "required": True, "placeholder": "输入主题"}],
        "isEnabled": True,
        "createdAt": "2026-12-16T00:00:00.000Z",
        "updatedAt": "2026-12-16T00:00:00.000Z",
    }
    assert api.mock_control("set_skills", skills=[skill]).ok

    chat = ChatApp(driver)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()

    # 输入 /paper 唤出菜单并点击 → 打开参数表单 → 填半截点取消
    chat.type_prompt("/paper")
    menu_item = WebDriverWait(driver, 15).until(lambda d: d.find_element(By.CSS_SELECTOR, ".oc-skill-menu-item"))
    menu_item.click()
    dlg = WebDriverWait(driver, 10).until(lambda d: d.find_element(By.CSS_SELECTOR, ".oc-skill-dialog[role='dialog']"))
    dlg.find_element(By.CSS_SELECTOR, "input").send_keys("HALF-CANCEL-53")
    dlg.find_element(By.XPATH, ".//button[contains(.,'取消')]").click()
    WebDriverWait(driver, 10).until(lambda d: not d.find_elements(By.CSS_SELECTOR, ".oc-skill-dialog"))
    assert len(chat.user_bubbles()) == 0

    # 再次打开填半截后直接刷新：弹窗消失、未发出半截 prompt
    driver.find_element(By.CSS_SELECTOR, ".oc-skill-menu-item").click()
    dlg2 = WebDriverWait(driver, 10).until(lambda d: d.find_element(By.CSS_SELECTOR, ".oc-skill-dialog[role='dialog']"))
    dlg2.find_element(By.CSS_SELECTOR, "input").send_keys("HALF-REFRESH-53")
    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    chat.wait_mounted()
    record(evidence, "U53 after cancel and refresh", users=chat.user_bubbles(), composer=_composer_value(driver))
    assert not driver.find_elements(By.CSS_SELECTOR, ".oc-skill-dialog")
    assert len(chat.user_bubbles()) == 0


def test_u55_checkpoint_failure_409_keeps_session_and_allows_retry(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U55（set_checkpoint_fail 让 DELETE 返回 409）")
    chat = ChatApp(driver)
    rail.ensure_at_least_n_sessions(2)
    sid, _ = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    idx = rail.active_agent_session_index()
    assert idx is not None
    before_count = rail.agent_session_count()

    assert api.mock_control("set_checkpoint_fail", fail=True).ok
    # 触发删除并确认，等待 409 错误提示出现而不要求列表项被移除
    rail._open_session_menu_and_click(idx, "//div[contains(@class,'p21-menu')]//button[contains(.,'删除任务')]")
    rail._handle_confirm(True)

    WebDriverWait(driver, 15).until(
        lambda d: d.find_elements(By.XPATH, "//*[contains(.,'云端快照保存失败')]")
    )
    assert rail.agent_session_count() == before_count
    assert any(s["id"] == sid for s in api.sessions(workspace_id).body["sessions"])

    # 恢复快照服务后再次删除 → 成功移除
    assert api.mock_control("set_checkpoint_fail", fail=False).ok
    rail.delete_agent_session_by_index(idx, confirm=True)
    record(evidence, "U55 recovered after 409", afterCount=rail.agent_session_count())
    assert rail.agent_session_count() == before_count - 1
    assert not any(s["id"] == sid for s in api.sessions(workspace_id).body["sessions"])


def test_u58_sandbox_credential_rotation_preserves_history_and_context(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U58（rotate_credentials 模拟 55 分钟凭据替换）")
    chat = ChatApp(driver)
    sid, oc = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("请记住口令 CRED-ROTATE-58")

    before_sbx = next(
        s["sandboxId"] for s in api.get("/api/sandbox/me").body["sandboxes"] if s["sessionId"] == sid
    )
    rotated = api.mock_control("rotate_credentials", sessionId=sid)
    assert rotated.ok
    after_sbx = next(
        s["sandboxId"] for s in api.get("/api/sandbox/me").body["sandboxes"] if s["sessionId"] == sid
    )
    assert after_sbx != before_sbx

    follow = chat.send_and_wait("口令是什么？")
    record(evidence, "U58 rotated", beforeSbx=before_sbx, afterSbx=after_sbx, reply=follow.assistant[:150])
    assert "CRED-ROTATE-58" in follow.assistant
    assert api.runtime_get(workspace_id, sid).body["opencodeSessionId"] == oc
