"""生命周期边界补充（U31、U33、U37–U40、U44、U45、U56）。

对照 docs/对话生命周期验收.md §2 U31–U59。依赖 Mock 控制面（ACCEPT_MOCK_MODE=1）的用例
在 Live 栈上记「未执行」（SKIP）；U39 / U40 只用产品 UI 与 API，Live 也可跑。
"""

from __future__ import annotations

import time

import pytest
from selenium.common.exceptions import StaleElementReferenceException
from selenium.webdriver.common.by import By
from selenium.webdriver.support.ui import WebDriverWait

from config import AcceptConfig
from conftest import record
from lib.api_client import BrowserApi
from lib.auth import _dismiss_onboarding, _mark_onboarding_skipped_for_user
from lib.pages.chat_app import ChatApp
from lib.pages.rail import RailPage
from lib.pages.runtime import RuntimePage

pytestmark = [pytest.mark.edge, pytest.mark.requires_auth]

NEW_SESSION_BTN = (By.CSS_SELECTOR, "button[aria-label='新建对话任务']")
SESSIONS_LOAD_ERROR = (By.CSS_SELECTOR, "[data-testid='sessions-load-error']")
SESSIONS_LOAD_RETRY = (By.CSS_SELECTOR, "[data-testid='sessions-load-retry']")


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
) -> str:
    rail.ensure_at_least_n_sessions(1)
    rail.create_agent_session()
    runtime.wait_cold(timeout=cfg.hot_timeout_s)
    sid = api.sessions(workspace_id).body["activeSessionId"]
    runtime.click_continue()
    settled = runtime.wait_ready(timeout=cfg.cold_ready_timeout_s)
    if settled == "billing_rejected":
        pytest.skip("未执行：账户计费拒绝 continue")
    assert settled in {"ready", "app_loading"}, settled
    chat.wait_mounted()
    return sid


def _runtime_session_id(driver) -> str:
    els = driver.find_elements(*RuntimePage.ROOT)
    return (els[0].get_attribute("data-session-id") or "") if els else ""


def _input_value(driver) -> str:
    els = driver.find_elements(*ChatApp.OC_INPUT)
    return (els[0].get_attribute("value") or "") if els else ""


def _session_name(api: BrowserApi, workspace_id: str, sid: str) -> str:
    for item in api.sessions(workspace_id).body["sessions"]:
        if item["id"] == sid:
            return item["name"]
    raise LookupError(sid)


def _safe_names(rail: RailPage) -> list[str]:
    try:
        return rail.agent_session_names()
    except StaleElementReferenceException:
        return []


def test_u31_stop_still_works_after_refresh_mid_generation(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U31（稳定长流式 VERY_SLOW）")
    chat = ChatApp(driver)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)

    chat.send_prompt("VERY_SLOW U31 生成中刷新再停止")
    chat.wait_streaming(timeout=10)
    WebDriverWait(driver, 15).until(lambda d: len(chat.assistant_bubbles()) >= 1)

    driver.refresh()
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()
    # 刷新后页面没有本地回合，只靠轮询里未完成的助手消息判断「仍在生成」。
    WebDriverWait(driver, 15).until(lambda d: chat.is_streaming())
    record(evidence, "U31 streaming after refresh", streaming=chat.is_streaming())

    chat.stop_generation(timeout=20)
    time.sleep(2.5)
    assert not chat.is_streaming(), "刷新后点停止应结束生成态"
    assert not driver.find_elements(*ChatApp.OC_STOP), "停止后不应还显示停止按钮"
    assert not chat.has_steer_confirm()

    turn = chat.send_and_wait("U31-AFTER-STOP 请简短回答")
    assert not chat.has_steer_confirm(), "停止后的下一句不应被当成 steer"
    assert "U31-AFTER-STOP" in " ".join(chat.user_bubbles())
    assert turn.assistant.strip()


def test_u33_ttl_recycle_while_watching_turns_cold_and_resumes(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U33（force_cold 模拟空闲回收）")
    chat = ChatApp(driver)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("请记住口令 TTL-33-KEEP")

    assert api.mock_control("force_cold", sessionId=sid, reason="idle_ttl").ok
    started = time.monotonic()
    # 页面停在原处不操作：轮询撞到网关 503 → 重查运行时 → 变 cold。
    runtime.wait_status("cold", timeout=25)
    noticed_s = time.monotonic() - started
    chat.wait_cold_echo(timeout=15)
    users = chat.user_bubbles()
    record(evidence, "U33 page noticed recycle", seconds=round(noticed_s, 1), coldUsers=users)
    assert any("TTL-33-KEEP" in u for u in users), f"冷回显应保留回收前历史: {users}"
    # main 设计为冷态保留可用冷输入框（发送自动唤醒），且不再挂载热态 OpencodeChat。
    assert not runtime.has_native_chat(), "回收后不应继续挂载热态 OpencodeChat"
    assert driver.find_elements(By.CSS_SELECTOR, "[data-testid='cold-history']"), "回收后应呈现冷态历史视图"

    runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    follow = chat.send_and_wait("口令是什么？")
    assert "TTL-33-KEEP" in follow.assistant


def test_u37_delete_session_while_generating(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U37（稳定长流式 VERY_SLOW）")
    chat = ChatApp(driver)
    rail.ensure_at_least_n_sessions(2)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_prompt("VERY_SLOW U37 生成中删除这个会话")
    chat.wait_streaming(timeout=10)

    idx = rail.active_agent_session_index()
    assert idx is not None
    rail.delete_agent_session_by_index(idx, confirm=True)

    WebDriverWait(driver, 20).until(lambda d: _runtime_session_id(d) not in ("", sid))
    listed = [s["id"] for s in api.sessions(workspace_id).body["sessions"]]
    assert sid not in listed
    assert not driver.find_elements(By.XPATH, "//*[contains(.,'删除失败')]"), "删除生成中的会话不应报删除失败"
    sandboxes = (api.mock_state().body or {}).get("sandboxes") or []
    rec = next((s for s in sandboxes if s.get("sessionId") == sid), None)
    record(evidence, "U37 delete while generating", newActive=_runtime_session_id(driver), sandbox=rec)
    assert rec is not None and rec.get("status") == "terminated" and rec.get("releaseReason") == "session_closed"


def test_u38_other_tab_leaves_a_session_deleted_elsewhere(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U38（Mock 控制面对已删除会话返回 403）")
    chat = ChatApp(driver)
    rail.ensure_at_least_n_sessions(2)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    chat.send_and_wait("U38 两个标签页打开同一会话")
    name = _session_name(api, workspace_id, sid)
    tab_a = driver.current_window_handle

    driver.switch_to.new_window("tab")
    tab_b = driver.current_window_handle
    driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    runtime.wait_ready(timeout=cfg.hot_timeout_s)
    chat.wait_mounted()

    driver.switch_to.window(tab_a)
    rail.delete_agent_session_by_index(rail.agent_session_names().index(name), confirm=True)

    driver.switch_to.window(tab_b)
    try:
        WebDriverWait(driver, 30).until(lambda d: _runtime_session_id(d) not in ("", sid))
        WebDriverWait(driver, 10).until(lambda d: name not in _safe_names(rail))
        runtime.wait_present()
        record(evidence, "U38 tab B moved off", newActive=_runtime_session_id(driver), status=runtime.status())
        assert runtime.status() != "forbidden", "标签页 B 应切到可用会话，而不是停在 403 面板"
    finally:
        driver.close()
        driver.switch_to.window(tab_a)


def test_u39_manual_name_survives_first_prompt(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    chat = ChatApp(driver)
    rail.ensure_at_least_n_sessions(1)
    created = api.create_session(workspace_id, name="新对话")
    assert created.ok
    sid = created.body["session"]["id"]
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 20).until(lambda d: "新对话" in _safe_names(rail))
    rail.select_agent_session_by_name("新对话")
    runtime.wait_present(session_id=sid)
    if runtime.status() == "cold":
        runtime.click_continue()
    assert runtime.wait_ready(timeout=cfg.cold_ready_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()

    custom = "U39-我的命名"
    idx = rail.active_agent_session_index()
    assert idx is not None
    rail.rename_agent_session_by_index(idx, custom, confirm=True)

    chat.send_and_wait("钙钛矿电池湿热稳定性测试方案")
    time.sleep(2)
    names = rail.agent_session_names()
    record(evidence, "U39 names after first prompt", names=names)
    assert custom in names, f"手动命名不应被首问自动命名覆盖: {names}"
    assert not any("钙钛矿" in n for n in names)
    assert _session_name(api, workspace_id, sid) == custom


def test_u40_rapid_new_session_clicks_create_one(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    rail.ensure_at_least_n_sessions(1)
    before_rail = rail.agent_session_count()
    before_api = len(api.sessions(workspace_id).body["sessions"])
    btn = WebDriverWait(driver, 15).until(lambda d: d.find_element(*NEW_SESSION_BTN))
    driver.execute_script("const b = arguments[0]; b.click(); b.click(); b.click();", btn)

    WebDriverWait(driver, 20).until(lambda d: rail.agent_session_count() > before_rail)
    time.sleep(2.5)
    after_api = len(api.sessions(workspace_id).body["sessions"])
    record(evidence, "U40 rapid clicks", beforeRail=before_rail, afterRail=rail.agent_session_count(), beforeApi=before_api, afterApi=after_api)
    assert rail.agent_session_count() == before_rail + 1
    assert after_api == before_api + 1


def test_u44_draft_survives_sign_in_expiry(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U44（expire_session 让登录态过期）")
    chat = ChatApp(driver)
    sid = _ready_fresh(cfg, api, workspace_id, rail, runtime, chat)
    draft = "DRAFT-44 登录过期前没来得及发出的问题"

    def _find_draft_in_storage(drv) -> str | None:
        return drv.execute_script(
            """
            const sid = arguments[0];
            for (const store of [window.localStorage, window.sessionStorage]) {
                for (let i = 0; i < store.length; i++) {
                    const k = store.key(i);
                    if (k && k.includes('agent-draft:') && k.endsWith(':' + sid)) {
                        return store.getItem(k);
                    }
                }
            }
            return null;
            """,
            sid,
        )

    chat.type_prompt(draft)
    WebDriverWait(driver, 5).until(lambda d: _find_draft_in_storage(d) == draft)

    assert api.mock_control("expire_session").ok
    send = driver.find_element(*ChatApp.OC_SEND)
    driver.execute_script("arguments[0].click()", send)

    # 发送被 401 拒绝：要么输入框还回原文，要么已被带去登录页；草稿都必须还在。
    WebDriverWait(driver, 20).until(lambda d: "/login" in d.current_url or _input_value(d) == draft)
    went_to_login = "/login" in driver.current_url
    stored = _find_draft_in_storage(driver)
    record(evidence, "U44 after 401", url=driver.current_url, wentToLogin=went_to_login, stored=stored)
    assert stored == draft

    # Keycloak 的 SSO 会话仍在：登录入口静默签回原工作区。
    driver.get(f"{cfg.base_url}/api/auth/oidc/start?next=/workspace/{workspace_id}")
    rail.wait_ready()
    runtime.wait_present(session_id=sid)
    assert runtime.wait_ready(timeout=cfg.hot_timeout_s) in {"ready", "app_loading"}
    chat.wait_mounted()
    WebDriverWait(driver, 10).until(lambda d: _input_value(d) == draft)

    before_users = len(chat.user_bubbles())
    driver.execute_script("arguments[0].click()", driver.find_element(*ChatApp.OC_SEND))
    chat.wait_turn_settled(min_users=before_users + 1, min_assistants=1, timeout=60)
    assert any("DRAFT-44" in u for u in chat.user_bubbles())
    WebDriverWait(driver, 5).until(lambda d: _find_draft_in_storage(d) is None)


def test_u45_account_switch_does_not_leak_cached_sessions(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U45（set_user 切换账号）")
    rail.ensure_at_least_n_sessions(1)
    first = api.sessions(workspace_id).body["sessions"][0]
    assert api.rename_session(workspace_id, first["id"], "A-SECRET-45").ok
    driver.refresh()
    rail.wait_ready()
    WebDriverWait(driver, 15).until(lambda d: "A-SECRET-45" in _safe_names(rail))
    a_key = f"ib:u:user_demo:agent-sessions:{workspace_id}"
    assert "A-SECRET-45" in (driver.execute_script("return localStorage.getItem(arguments[0])", a_key) or "")

    # A 登出，B 在同一浏览器登录。
    assert api.post("/api/auth/logout").ok
    assert api.mock_control("set_user", id="user_b45", email="b45@innoscale.cn", name="账号B").ok
    _mark_onboarding_skipped_for_user(driver, "user_b45")
    driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
    _dismiss_onboarding(driver)

    seen: list[str] = []
    deadline = time.time() + 6
    while time.time() < deadline:
        seen.extend(_safe_names(rail))
        time.sleep(0.1)
    record(evidence, "U45 rail during B hydration", seen=sorted(set(seen)))
    assert not any("A-SECRET-45" in n for n in seen), "B 的左栏绝不能出现 A 的缓存会话"
    WebDriverWait(driver, 15).until(lambda d: _safe_names(rail) == ["新对话"])
    assert (api.me().body or {}).get("user", {}).get("id") == "user_b45"

    b_key = f"ib:u:user_b45:agent-sessions:{workspace_id}"
    b_cache = driver.execute_script("return localStorage.getItem(arguments[0])", b_key) or ""
    assert "A-SECRET-45" not in b_cache
    assert "A-SECRET-45" in (driver.execute_script("return localStorage.getItem(arguments[0])", a_key) or "")

    # 切回 A：A 自己的数据还在。
    assert api.post("/api/auth/logout").ok
    assert api.mock_control("set_user", id="user_demo").ok
    driver.get(f"{cfg.base_url}/workspace/{workspace_id}")
    WebDriverWait(driver, 20).until(lambda d: "A-SECRET-45" in _safe_names(rail))


def test_u56_history_down_shows_error_not_empty(
    driver, cfg: AcceptConfig, api: BrowserApi, workspace_id: str, rail: RailPage, runtime: RuntimePage, evidence: dict,
):
    _need_mock(cfg, "U56（set_history_down 让 COS 返回 503）")
    assert api.mock_control("set_history_down", down=True).ok
    # 首次在这台浏览器打开：没有本机缓存。
    driver.execute_script(
        "for (const k of Object.keys(localStorage)) { if (/agent-sessions|agent-active-session/.test(k)) localStorage.removeItem(k); }"
    )
    driver.refresh()

    WebDriverWait(driver, 25).until(lambda d: d.find_elements(*SESSIONS_LOAD_ERROR))
    assert not driver.find_elements(By.XPATH, "//*[contains(text(),'没有可显示的会话')]"), "COS 故障不能显示成「没有会话」"
    assert rail.agent_session_count() == 0
    record(evidence, "U56 error panel", text=driver.find_element(*SESSIONS_LOAD_ERROR).text)

    assert api.mock_control("set_history_down", down=False).ok
    retry = driver.find_element(*SESSIONS_LOAD_RETRY)
    driver.execute_script("arguments[0].click()", retry)
    rail.wait_agent_sessions(at_least=1, timeout=20)
    WebDriverWait(driver, 10).until(lambda d: not d.find_elements(*SESSIONS_LOAD_ERROR))
    runtime.wait_present()
