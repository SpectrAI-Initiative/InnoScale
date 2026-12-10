"""WebDriver factory. Defaults to Edge on Windows; Selenium Manager pulls the driver."""

from __future__ import annotations

from selenium import webdriver
from selenium.webdriver.edge.options import Options as EdgeOptions
from selenium.webdriver.chrome.options import Options as ChromeOptions
from selenium.webdriver.chrome.service import Service as ChromeService

from config import AcceptConfig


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
        return webdriver.Edge(options=options)

    if browser in {"chrome", "chromium"}:
        options = ChromeOptions()
        if cfg.headless:
            options.add_argument("--headless=new")
        options.add_argument("--window-size=1440,960")
        options.add_argument("--disable-gpu")
        options.add_argument("--no-sandbox")
        options.add_argument("--disable-dev-shm-usage")
        options.set_capability("goog:loggingPrefs", {"browser": "ALL", "performance": "ALL"})
        # A pinned Chrome for Testing build (ACCEPT_CHROME_BINARY + ACCEPT_CHROMEDRIVER)
        # makes runs reproducible and avoids Selenium Manager downloads.
        if cfg.chrome_binary:
            options.binary_location = cfg.chrome_binary
        service = ChromeService(executable_path=cfg.chromedriver) if cfg.chromedriver else None
        return webdriver.Chrome(options=options, service=service) if service else webdriver.Chrome(options=options)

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
