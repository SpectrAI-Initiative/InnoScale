"""Pytest fixtures for dialogue-lifecycle Selenium acceptance (local Daily stack)."""

from __future__ import annotations

import json
import logging
import os
import sys
import time
from pathlib import Path

import pytest
from selenium.webdriver.remote.webdriver import WebDriver

ROOT = Path(__file__).resolve().parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from config import AcceptConfig, load_config  # noqa: E402
from lib.api_client import BrowserApi  # noqa: E402
from lib.auth import ensure_logged_in, workspace_id_from_url  # noqa: E402
from lib.browser import create_driver  # noqa: E402
from lib.pages.rail import RailPage  # noqa: E402
from lib.pages.runtime import RuntimePage  # noqa: E402

log = logging.getLogger("accept")


def pytest_configure(config: pytest.Config) -> None:
    reports = ROOT / "reports"
    reports.mkdir(exist_ok=True)


@pytest.fixture(scope="session")
def cfg() -> AcceptConfig:
    return load_config()


@pytest.fixture(autouse=True)
def _free_case_snapshots(cfg: AcceptConfig):
    """AGS keeps one snapshot per released session and the account allows 10 in all.
    Delete the snapshots this case created so the next case is not refused with
    LimitExceeded.SandboxSnapshot (reported as a production blocker, not hidden)."""
    if cfg.mock_mode:
        yield
        return
    started = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.time() - 5))
    yield
    try:
        from lib.cloud import ags_call, stack_env

        if stack_env().get("SANDBOX_PROVIDER") != "ags":
            return
        items = ags_call("DescribeSandboxSnapshotList", {"Limit": 100}).get("SnapshotSet") or []
        mine = [i for i in items if (i.get("SnapshotName") or "").startswith("innoscale-") and (i.get("CreateTime") or "") >= started]
        for item in mine:
            ags_call("DeleteSandboxSnapshot", {"SnapshotId": item["SnapshotId"]})
        if mine:
            logging.getLogger("accept").info("freed %d AGS snapshot(s) this case created", len(mine))
    except Exception as exc:  # noqa: BLE001 — cleanup must not mask the case's own result
        logging.getLogger("accept").warning("snapshot cleanup failed: %s", exc)


@pytest.fixture(scope="session")
def require_auth(cfg: AcceptConfig) -> AcceptConfig:
    if not cfg.can_auth:
        pytest.skip(
            "未执行：缺少登录环境（"
            + " / ".join(cfg.missing_auth)
            + "）。对照 docs/对话生命周期验收.md §3：缺环境记未执行，不算功能失败。"
        )
    return cfg


def _reset_mock_server(cfg: AcceptConfig) -> None:
    import urllib.request

    payload = json.dumps({
        "action": "reset",
        "newSessionsCold": True,
        "quotaPolicy": "dynamic",
        "startMs": 300,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{cfg.base_url}/api/mock/control",
        data=payload,
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=10) as resp:
        assert resp.status == 200


def _start_clean(drv: WebDriver, who: str, cfg: AcceptConfig | None = None) -> None:
    """Each case owns its sandboxes: a failed case must not leave the 2-per-user cap full for the next."""
    # relay-prep leaves a live sandbox for relay-rotate to find after the api restarts with a new key.
    if os.environ.get("ACCEPT_GATE_ENV") in ("relay-prep", "relay-rotate"):
        return
    if cfg and cfg.mock_mode:
        return
    try:
        released = BrowserApi(drv).release_all_sandboxes()
        if released:
            logging.getLogger("accept").info("%s: force-released %d leftover sandbox(es)", who, released)
    except Exception as exc:  # noqa: BLE001 — cleanup must not mask the case's own result
        logging.getLogger("accept").warning("%s: sandbox cleanup failed: %s", who, exc)


@pytest.fixture
def driver(cfg: AcceptConfig, require_auth: AcceptConfig) -> WebDriver:
    if cfg.mock_mode:
        _reset_mock_server(cfg)
    drv = create_driver(cfg)
    drv.set_page_load_timeout(60)
    drv.implicitly_wait(0)
    try:
        ensure_logged_in(drv, cfg)
        _start_clean(drv, "account 1", cfg)
        yield drv
        _start_clean(drv, "account 1 teardown", cfg)
    finally:
        try:
            drv.quit()
        except Exception:  # noqa: BLE001
            pass


@pytest.fixture
def driver2(cfg: AcceptConfig, require_auth: AcceptConfig) -> WebDriver:
    """A second account (ACCEPT_EMAIL_2 / ACCEPT_PASSWORD_2) for cross-user gates."""
    if not (cfg.email2 and cfg.password2):
        pytest.skip("未执行：缺少第二个账号（ACCEPT_EMAIL_2 / ACCEPT_PASSWORD_2）")
    from dataclasses import replace

    second = replace(cfg, email=cfg.email2, password=cfg.password2, cookie="", workspace_id="")
    drv = create_driver(second)
    drv.set_page_load_timeout(60)
    try:
        ensure_logged_in(drv, second)
        _start_clean(drv, "account 2")
        yield drv
        _start_clean(drv, "account 2 teardown")
    finally:
        try:
            drv.quit()
        except Exception:  # noqa: BLE001
            pass


@pytest.fixture
def guest_driver(cfg: AcceptConfig) -> WebDriver:
    """A browser that does not log in: for gates where the control plane must refuse to start."""
    drv = create_driver(cfg)
    drv.set_page_load_timeout(60)
    try:
        yield drv
    finally:
        try:
            drv.quit()
        except Exception:  # noqa: BLE001
            pass


@pytest.fixture
def api(driver: WebDriver) -> BrowserApi:
    return BrowserApi(driver)


@pytest.fixture
def workspace_id(driver: WebDriver, cfg: AcceptConfig) -> str:
    if cfg.workspace_id:
        driver.get(f"{cfg.base_url}/workspace/{cfg.workspace_id}")
        return cfg.workspace_id
    return workspace_id_from_url(driver)


@pytest.fixture
def rail(driver: WebDriver, workspace_id: str) -> RailPage:
    page = RailPage(driver)
    page.wait_ready()
    return page


@pytest.fixture
def runtime(driver: WebDriver) -> RuntimePage:
    return RuntimePage(driver)


@pytest.fixture
def evidence(request: pytest.FixtureRequest) -> dict:
    """Collect per-test evidence written to reports/ on teardown, with a screenshot of the page."""
    bag: dict = {"test": request.node.nodeid, "startedAt": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "steps": []}
    yield bag
    bag["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    stamp = int(time.time())
    for name in ("driver", "driver2", "guest_driver"):
        drv = request.node.funcargs.get(name) if hasattr(request.node, "funcargs") else None
        if drv is None:
            continue
        try:
            shot = ROOT / "reports" / f"{request.node.name}-{name}-{stamp}.png"
            drv.save_screenshot(str(shot))
            bag.setdefault("screenshots", []).append(shot.name)
            bag.setdefault("pages", {})[name] = drv.current_url
        except Exception as exc:  # noqa: BLE001 — evidence must not fail the test
            bag.setdefault("screenshotErrors", []).append(f"{name}: {exc}")
    out = ROOT / "reports" / f"{request.node.name}-{stamp}.json"
    out.write_text(json.dumps(bag, ensure_ascii=False, indent=2), encoding="utf-8")
    log.info("wrote evidence %s", out)


def record(evidence: dict, title: str, **payload) -> None:
    evidence.setdefault("steps", []).append({"title": title, **payload})
