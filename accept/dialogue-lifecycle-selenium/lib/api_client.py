"""Control-plane helpers via the browser origin (same cookies as the UI).

Assertions for four-layer lifecycle use these JSON answers; UI clicks drive the flow.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from selenium.webdriver.remote.webdriver import WebDriver


@dataclass
class ApiResult:
    status: int
    body: Any
    text: str
    ms: float

    @property
    def ok(self) -> bool:
        return 200 <= self.status < 300


_FETCH_JS = """
const [method, path, body, timeoutMs] = arguments;
const callback = arguments[arguments.length - 1];
const started = performance.now();
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
const init = {
  method,
  credentials: "same-origin",
  redirect: "manual",
  signal: ctrl.signal,
  headers: { accept: "application/json" },
};
if (body !== undefined && body !== null) {
  init.headers["content-type"] = "application/json";
  init.body = typeof body === "string" ? body : JSON.stringify(body);
}
fetch(path, init)
  .then(async (res) => {
    const text = await res.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (_) { parsed = null; }
    clearTimeout(timer);
    callback({
      status: res.status,
      text,
      body: parsed,
      ms: Math.round(performance.now() - started),
    });
  })
  .catch((err) => {
    clearTimeout(timer);
    callback({
      status: 0,
      text: String(err && err.message ? err.message : err),
      body: null,
      ms: Math.round(performance.now() - started),
    });
  });
"""


class BrowserApi:
    def __init__(self, driver: WebDriver, timeout_ms: int = 60_000) -> None:
        self.driver = driver
        self.timeout_ms = timeout_ms

    def request(self, method: str, path: str, body: Any | None = None) -> ApiResult:
        raw = self.driver.execute_async_script(_FETCH_JS, method, path, body, self.timeout_ms)
        return ApiResult(
            status=int(raw.get("status") or 0),
            body=raw.get("body"),
            text=str(raw.get("text") or ""),
            ms=float(raw.get("ms") or 0),
        )

    def get(self, path: str) -> ApiResult:
        return self.request("GET", path)

    def post(self, path: str, body: Any | None = None) -> ApiResult:
        return self.request("POST", path, body)

    def delete(self, path: str) -> ApiResult:
        return self.request("DELETE", path)

    def patch(self, path: str, body: Any | None = None) -> ApiResult:
        return self.request("PATCH", path, body)

    def me(self) -> ApiResult:
        return self.get("/api/auth/me")

    def workspaces(self) -> ApiResult:
        return self.get("/api/workspaces")

    def sessions(self, workspace_id: str) -> ApiResult:
        return self.get(f"/api/workspaces/{workspace_id}/agent-sessions")

    def create_session(self, workspace_id: str, name: str | None = None) -> ApiResult:
        body: dict[str, Any] = {}
        if name:
            body["name"] = name
        return self.post(f"/api/workspaces/{workspace_id}/agent-sessions", body)

    def delete_session(self, workspace_id: str, session_id: str) -> ApiResult:
        return self.delete(f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}")

    def get_session(self, workspace_id: str, session_id: str) -> ApiResult:
        return self.get(f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}")

    def rename_session(self, workspace_id: str, session_id: str, name: str) -> ApiResult:
        return self.patch(f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}", {"name": name})

    def mock_state(self) -> ApiResult:
        return self.get("/api/mock/state")

    def mock_control(self, action: str, **payload: Any) -> ApiResult:
        return self.post("/api/mock/control", {"action": action, **payload})

    def runtime_get(self, workspace_id: str, session_id: str) -> ApiResult:
        return self.get(f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}/runtime")

    def runtime_open(self, workspace_id: str, session_id: str) -> ApiResult:
        return self.post(
            f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}/runtime",
            {"intent": "open"},
        )

    def runtime_continue(self, workspace_id: str, session_id: str) -> ApiResult:
        return self.post(
            f"/api/workspaces/{workspace_id}/agent-sessions/{session_id}/runtime",
            {"intent": "continue"},
        )

    def release(self, session_id: str, force: bool = False) -> ApiResult:
        body = {"force": True} if force else {}
        return self.post(f"/api/sandbox/sessions/{session_id}/release", body)

    def release_all_sandboxes(self) -> int:
        """Force-release every live sandbox of the signed-in account; returns how many."""
        got = self.get("/api/sandbox/me")
        if not got.ok:
            return 0
        live = [s for s in ((got.body or {}).get("sandboxes") or []) if s.get("status") in ("creating", "bound", "busy", "paused")]
        for sandbox in live:
            self.release(sandbox["sessionId"], force=True)
        return len(live)

    def gateway_prompt(self, product_session_id: str, opencode_session_id: str, text: str) -> ApiResult:
        """Send one queued prompt through the Gateway (browser never sees sandbox URL)."""
        # Browser → Gateway: OpenCode's /api/x is exposed as /api/opencode/api/x
        path = f"/api/opencode/api/session/{opencode_session_id}/prompt"
        # Use page fetch so cookies + same-origin apply; header binds product session.
        js = """
        const [path, productSessionId, payload, timeoutMs] = arguments;
        const callback = arguments[arguments.length - 1];
        const started = performance.now();
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs || 60000);
        fetch(path, {
          method: "POST",
          credentials: "same-origin",
          signal: ctrl.signal,
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "x-innoscale-session": productSessionId,
          },
          body: JSON.stringify(payload),
        }).then(async (res) => {
          const text = await res.text();
          let parsed = null;
          try { parsed = text ? JSON.parse(text) : null; } catch (_) {}
          clearTimeout(timer);
          callback({ status: res.status, text, body: parsed, ms: Math.round(performance.now() - started) });
        }).catch((err) => {
          clearTimeout(timer);
          callback({ status: 0, text: String(err && err.message ? err.message : err), body: null, ms: Math.round(performance.now() - started) });
        });
        """
        payload = {"text": text, "delivery": "queue"}
        raw = self.driver.execute_async_script(js, path, product_session_id, payload, self.timeout_ms)
        return ApiResult(
            status=int(raw.get("status") or 0),
            body=raw.get("body"),
            text=str(raw.get("text") or ""),
            ms=float(raw.get("ms") or 0),
        )


def clip(value: Any, limit: int = 400) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit] + "…"
