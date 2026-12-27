"""Register an acceptance account in the daily Keycloak, the runbook's way, without SSH.

docs/ops/开发说明.md §7: daily Keycloak sends no real mail; the verification mail lands
in Mailpit on the daily Keycloak CVM (loopback only). This script registers through
the real page, reads that one mail through the TAT agent (read-only curl of
Mailpit's API on the CVM), opens the link and sets the password.

  python env/register-daily-account.py            # ACCEPT_EMAIL / ACCEPT_PASSWORD
  python env/register-daily-account.py --second   # ACCEPT_EMAIL_2 / ACCEPT_PASSWORD_2
  --send-only        submit the registration and stop (the mail goes wherever daily SMTP sends it)
  --link URL         finish with a verification link someone received (valid 5 minutes)

Needs TENCENTCLOUD_SECRET_ID/KEY (ACCEPT_STACK_ENV) and DAILY_KEYCLOAK_INSTANCE
(default ins-kxqvtyfj, innoscale-keycloak-daily).
"""

from __future__ import annotations

import json
import os
import re
import shlex
import sys
import time
from dataclasses import replace
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from selenium.webdriver.common.by import By  # noqa: E402
from selenium.webdriver.support import expected_conditions as EC  # noqa: E402
from selenium.webdriver.support.ui import WebDriverWait  # noqa: E402

from config import load_config  # noqa: E402
from lib.browser import create_driver  # noqa: E402
from lib.cloud import tat_run  # noqa: E402

KEYCLOAK_CVM = os.environ.get("DAILY_KEYCLOAK_INSTANCE", "ins-kxqvtyfj")


def page_text(driver, email: str) -> str:
    body = driver.find_element(By.TAG_NAME, "body").text
    return " | ".join(line.strip() for line in body.splitlines() if line.strip())[:400].replace(email, "<email>")


def latest_link(email: str, since: float) -> str | None:
    script = f"""
set -e
curl -s -G http://127.0.0.1:8025/api/v1/search --data-urlencode "query=to:{email}" --data-urlencode limit=3 > /tmp/mp-search.json
python3 - <<'PY'
import json, urllib.request
s = json.load(open("/tmp/mp-search.json"))
for m in s.get("messages", []):
    body = json.load(urllib.request.urlopen("http://127.0.0.1:8025/api/v1/message/" + m["ID"]))
    print(json.dumps({{"created": m.get("Created"), "subject": m.get("Subject"), "text": body.get("Text", "")[:4000]}}))
PY
"""
    output = tat_run(KEYCLOAK_CVM, script, timeout=60)
    best = None
    for line in output.splitlines():
        try:
            message = json.loads(line)
        except json.JSONDecodeError:
            continue
        created = message.get("created") or ""
        links = re.findall(r"https?://\S+?(?:login-actions|action-token)\S*", message.get("text", ""))
        if links and (best is None or created > best[0]):
            best = (created, links[0].rstrip(").,>\"'"))
    return best[1] if best else None


def main() -> int:
    second = "--second" in sys.argv
    send_only = "--send-only" in sys.argv
    given_link = sys.argv[sys.argv.index("--link") + 1] if "--link" in sys.argv else None
    cfg = load_config()
    email, password = (cfg.email2, cfg.password2) if second else (cfg.email, cfg.password)
    if not (email and password):
        print("missing account env", file=sys.stderr)
        return 2
    driver = create_driver(replace(cfg, email=email, password=password))
    wait = WebDriverWait(driver, 60)
    started = time.time()
    try:
        if given_link:
            return finish(driver, wait, given_link, email, password)
        driver.get(cfg.base_url + "/")
        wait.until(EC.element_to_be_clickable((By.CSS_SELECTOR, "button.railacct.guest-login-chip, button[aria-label='登录 InnoScale'], button.guest-login-mobile"))).click()
        frame = wait.until(EC.presence_of_element_located((By.CSS_SELECTOR, "dialog.gld-native iframe, iframe[title='InnoScale 账号']")))
        driver.switch_to.frame(frame)
        wait.until(EC.visibility_of_element_located((By.CSS_SELECTOR, "#username"))).send_keys(email)
        driver.find_element(By.CSS_SELECTOR, "#kc-login").click()
        field = wait.until(EC.visibility_of_element_located((By.CSS_SELECTOR, "#email, #password")))
        if field.get_attribute("id") == "password":
            print("account already exists in daily Keycloak")
            return 0
        if not field.get_attribute("value"):
            field.send_keys(email)
        driver.find_element(By.CSS_SELECTOR, "input[type=submit], button[type=submit]").click()
        time.sleep(3)
        print("after submit:", page_text(driver, email))
        driver.switch_to.default_content()
        if send_only:
            return 0

        link = None
        for _ in range(12):
            link = latest_link(email, started)
            if link:
                break
            time.sleep(5)
        if not link:
            print("no verification mail found in Mailpit", file=sys.stderr)
            return 1
        print("verification link found (token not printed)")
        return finish(driver, wait, link, email, password)
    finally:
        driver.quit()


def finish(driver, wait, link: str, email: str, password: str) -> int:
    if True:
        driver.get(link)
        time.sleep(4)
        # The Keycloak theme hands a top-level action link to the app (/?oneid=continue),
        # which reopens it in the login dialog's iframe; the form lives in there.
        frames = driver.find_elements(By.CSS_SELECTOR, "dialog.gld-native iframe, iframe[title='InnoScale 账号']")
        if frames:
            driver.switch_to.frame(frames[0])
            time.sleep(2)
        print("link page:", page_text(driver, email)[-200:])
        for _ in range(3):  # a confirmation click may come before the password form
            fields = driver.find_elements(By.CSS_SELECTOR, "#password-new, input[name=password-new]")
            if fields:
                break
            buttons = driver.find_elements(By.CSS_SELECTOR, "a[href*='login-actions'], input[type=submit], button[type=submit]")
            if not buttons:
                break
            buttons[0].click()
            time.sleep(3)
        new = wait.until(EC.visibility_of_element_located((By.CSS_SELECTOR, "#password-new, input[name=password-new]")))
        new.send_keys(password)
        driver.find_element(By.CSS_SELECTOR, "#password-confirm, input[name=password-confirm]").send_keys(password)
        driver.find_element(By.CSS_SELECTOR, "input[type=submit], button[type=submit]").click()
        time.sleep(4)
        print("after password:", page_text(driver, email), "| url:", driver.current_url.split("?")[0])
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
