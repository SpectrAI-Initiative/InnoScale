"""WebDriver factory. Defaults to Edge on Windows; Selenium Manager pulls the driver."""

from __future__ import annotations

from selenium import webdriver
from selenium.webdriver.edge.options import Options as EdgeOptions
from selenium.webdriver.chrome.options import Options as ChromeOptions
from selenium.webdriver.chrome.service import Service as ChromeService

from config import AcceptConfig

# Chrome/Edge 160 upgrade plain-HTTP navigations to HTTPS and, when the site has
# no HTTPS, show an interstitial (headless: an empty page). Local stacks are
# exempt; an HTTP-only remote stack such as pre.innoscale.cn is not, so the run
# turns the upgrade off there. Real users still see the warning until it has TLS.
NO_HTTPS_UPGRADE = "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,HttpsFirstModeV2ForTypicallySecureUsers"


def _http_remote(cfg: AcceptConfig) -> bool:
    from urllib.parse import urlparse

    url = urlparse(cfg.base_url)
    return url.scheme == "http" and (url.hostname or "") not in {"localhost", "127.0.0.1", "::1"}


def create_driver(cfg: AcceptConfig) -> webdriver.Remote:
    browser = cfg.browser
    if browser in {"edge", "msedge"}:
        options = EdgeOptions()
        if cfg.headless:
            options.add_argument("--headless=new")
        options.add_argument("--window-size=1440,960")
        options.add_argument("--disable-gpu")
        options.add_argument("--no-sandbox")
        options.add_argument("--disable-dev-shm-usage")
        options.set_capability("goog:loggingPrefs", {"browser": "ALL", "performance": "ALL"})
        if _http_remote(cfg):
            options.add_argument(NO_HTTPS_UPGRADE)
        return webdriver.Edge(options=options)

    if browser in {"chrome", "chromium"}:
        options = ChromeOptions()
        # Attach to an already-running Chrome (no new window):
        #   chrome --remote-debugging-port=9222 --user-data-dir=...
        #   ACCEPT_CHROME_DEBUGGER_ADDRESS=127.0.0.1:9222
        if cfg.chrome_debugger_address:
            options.add_experimental_option("debuggerAddress", cfg.chrome_debugger_address)
            service = ChromeService(executable_path=cfg.chromedriver) if cfg.chromedriver else None
            return webdriver.Chrome(options=options, service=service) if service else webdriver.Chrome(options=options)

        if cfg.headless:
            options.add_argument("--headless=new")
        options.add_argument("--window-size=1440,960")
        options.add_argument("--disable-gpu")
        options.add_argument("--no-sandbox")
        options.add_argument("--disable-dev-shm-usage")
        options.set_capability("goog:loggingPrefs", {"browser": "ALL", "performance": "ALL"})
        if _http_remote(cfg):
            options.add_argument(NO_HTTPS_UPGRADE)
        # Persistent profile keeps the Keycloak session across restarts so we do
        # not pop a fresh login window every time the accept script is relaunched.
        if cfg.chrome_user_data_dir:
            options.add_argument(f"--user-data-dir={cfg.chrome_user_data_dir}")
        # A pinned Chrome for Testing build (ACCEPT_CHROME_BINARY + ACCEPT_CHROMEDRIVER)
        # makes runs reproducible and avoids Selenium Manager downloads.
        if cfg.chrome_binary:
            options.binary_location = cfg.chrome_binary
        service = ChromeService(executable_path=cfg.chromedriver) if cfg.chromedriver else None
        last_err: Exception | None = None
        for _ in range(3):
            try:
                return webdriver.Chrome(options=options, service=service) if service else webdriver.Chrome(options=options)
            except Exception as err:  # noqa: BLE001
                last_err = err
                if "SessionNotCreatedException" not in type(err).__name__ and "session not created" not in str(err).lower():
                    raise
                import time as _time
                _time.sleep(1.0)
        assert last_err is not None
        raise last_err

    raise ValueError(f"Unsupported ACCEPT_BROWSER={browser!r}; use edge or chrome")


def parse_cookie_header(cookie_header: str) -> list[dict[str, str]]:
    """Parse `a=1; b=2` into Selenium add_cookie payloads (name/value only)."""
    items: list[dict[str, str]] = []
    for part in cookie_header.split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        value = value.strip()
        if name:
            items.append({"name": name, "value": value})
    return items
