"""Selenium T12–T20. Only for the isolated innoscale-t16 Docker mock fixture."""

import argparse
import json
import os
import re
import subprocess
import sys
import time
import traceback
from datetime import UTC, datetime
from pathlib import Path

from selenium import webdriver
from selenium.common.exceptions import (
    SessionNotCreatedException,
    StaleElementReferenceException,
)
from selenium.webdriver.common.by import By
from selenium.webdriver.common.keys import Keys
from selenium.webdriver.support.ui import WebDriverWait

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / ".runtime/t16"
BASE = "http://localhost:3016"
NETWORK = "innoscale-t16_default"
API = "innoscale-t16-api-1"
RAIL = ".rail-section-list .p21-t:not(.dr-item)"
CAP = "[data-testid=host-capsule]"
LIVE = "[data-testid=opencode-chat]"
COLD = "[data-testid=cold-composer-input]"
STOP = ".oc-chat-send.oc-chat-stop"
drivers = {}
metrics = {}


def docker(*args):
    return subprocess.check_output(
        ["docker", *args], encoding="utf-8", errors="replace", stderr=subprocess.STDOUT, timeout=30
    ).strip()


def containers(*filters):
    return docker(
        "ps",
        "--filter",
        "label=innoscale.sandbox=1",
        "--filter",
        "network=" + NETWORK,
        "--filter",
        "label=innoscale.sandbox.network=" + NETWORK,
        *filters,
        "--format",
        "{{.ID}}",
    ).splitlines()


def record(**data):
    metrics.update(data)
    print(datetime.now().isoformat(timespec="milliseconds"), data, flush=True)


def wait(d, fn, msg, seconds=25):
    return WebDriverWait(d, seconds, 0.075, ignored_exceptions=(StaleElementReferenceException,)).until(
        lambda _: fn(), msg
    )


def els(d, css):
    return d.find_elements(By.CSS_SELECTOR, css)


def el(d, css):
    return d.find_element(By.CSS_SELECTOR, css)


def visible(d, css, label=""):
    return next((e for e in els(d, css) if e.is_displayed() and e.is_enabled() and label in e.text), None)


def click(d, css, label=""):
    wait(d, lambda: visible(d, css, label), css + label).click()


def rail(d):
    return d.execute_script(
        """
      return Array.from(document.querySelectorAll(arguments[0]), e => ({
        title:e.querySelector('.p21-tn').innerText.trim(), active:e.classList.contains('cur'),
        state:e.querySelector('[data-testid=host-dot]')?.dataset.hostState || null
      }))""",
        RAIL,
    )


def state(d, title):
    return next((x["state"] for x in rail(d) if x["title"] == title), None)


def browser(user, cookie_from=None):
    opts = webdriver.ChromeOptions()
    for arg in ["--headless=new", "--window-size=1550,1050", "--disable-background-timer-throttling"]:
        opts.add_argument(arg)
    opts.set_capability("goog:loggingPrefs", {"browser": "ALL", "performance": "ALL"})
    try:
        d = webdriver.Chrome(options=opts)
    except SessionNotCreatedException:
        time.sleep(2)
        d = webdriver.Chrome(options=opts)
    drivers[user] = d
    if cookie_from:
        d.get(BASE + "/favicon.ico")
        for c in cookie_from.get_cookies():
            d.add_cookie(c)
        d.get(cookie_from.current_url)
    else:
        d.get(BASE + "/api/auth/oidc/start")
        click(d, f"button[name=preset][value={user}]")
        wait(d, lambda: "/workspace/" in d.current_url or els(d, "#register-name,.ob-in-name"), "login")
        if els(d, "#register-name"):
            el(d, "#register-name").send_keys(Keys.CONTROL, "a", Keys.NULL, user.capitalize())
            click(d, "form button[type=submit]")
        wait(d, lambda: "/workspace/" in d.current_url or els(d, ".ob-in-name"), "registration")
        if els(d, ".ob-in-name"):
            el(d, ".ob-in-name").send_keys(f"Init-{user}-{int(time.time())}")
            click(d, ".ob-btn")
    ready(d)
    return d


def ready(d):
    wait(d, lambda: rail(d) and visible(d, CAP), "rail and capsule")
    for b in els(d, "button"):
        if b.is_displayed() and b.text.strip() in ["跳过", "Skip", "跳过引导"]:
            b.click()
            break


def workspace(d, title):
    old = d.current_url.split("/workspace/")[1].split("?")[0]
    click(d, ".pspace-name")
    click(d, ".p21-drop .p21-mi-space", "新建")
    dlg = "[role=dialog] "

    def name_input():
        inp = visible(d, dlg + "input[placeholder*=名称]")
        if inp:
            return inp
        root = visible(d, dlg + ".space-y-1 button")
        if root:
            root.click()

    wait(d, name_input, "workspace dialog").send_keys(
        Keys.CONTROL, "a", Keys.NULL, f"{title}-{time.time_ns()}"
    )
    d.execute_script(
        """
      const old=location.pathname, sel=arguments[0], stale=document.querySelector(sel);
      window.measure={};
      // The Navigation API fires before the browser renders the new route.
      window.navigation?.addEventListener('currententrychange', function changed() {
        if (location.pathname === old) return;
        window.measure.start=performance.now();
        window.navigation.removeEventListener('currententrychange',changed);
      });
      const obs=new MutationObserver(() => {
        if(location.pathname===old || !location.pathname.includes('/workspace/')) return;
        const m=window.measure;
        m.start ??= performance.now();
        const row=document.querySelector(sel);
        if(row && row!==stale && row.getClientRects().length) {
          m.ms=performance.now()-m.start;
          obs.disconnect();
        }
      });
      obs.observe(document.body,{subtree:true,childList:true,attributes:true});
    """,
        RAIL,
    )
    click(d, dlg + "button", "创建")
    wait(d, lambda: old not in d.current_url and "/workspace/" in d.current_url, "workspace navigation")
    ready(d)
    wait(d, lambda: visible(d, COLD), "cold composer")
    return d.current_url.split("/workspace/")[1].split("?")[0]


def rename(d, name, new=False):
    if new:
        n = len(rail(d))
        click(d, ".rail-section-add[aria-label=新建对话任务]")
        wait(d, lambda: len(rail(d)) == n + 1, "new session")
    row = wait(d, lambda: el(d, RAIL + ".cur"), "active session")
    webdriver.ActionChains(d).move_to_element(row).perform()
    el(row, ".p21-more").click()
    click(d, ".p21-menu .p21-mi", "重命名")
    wait(d, lambda: visible(d, "[role=dialog] input"), "rename").send_keys(Keys.CONTROL, "a", Keys.NULL, name)
    click(d, "[role=dialog] button", "确认")
    wait(d, lambda: any(r["title"] == name and r["active"] for r in rail(d)), name)
    return name


def select(d, name):
    click(d, RAIL, name)
    wait(d, lambda: any(r["title"] == name and r["active"] for r in rail(d)), name)


def send(d, prompt):
    box = wait(d, lambda: visible(d, COLD + "," + LIVE + " textarea[aria-label=输入消息]"), "composer")
    box.send_keys(prompt)
    box.send_keys(Keys.ENTER)


def replies(d):
    return d.execute_script("""
      return Array.from(document.querySelectorAll('.oc-chat-row-assistant'),r=>({
        text:r.innerText, full:r.textContent, usage:r.querySelector('.oc-chat-usage')?.innerText,
        tokens:r.querySelector('.oc-chat-usage')?.title,
        conclusion:!!r.querySelector('.oc-chat-conclusion-mark'),
        interrupted:!!r.querySelector('[data-testid=oc-chat-interrupted-mark]'),
        done:!!r.querySelector('.oc-chat-actionbar')
      }))""")


def finish(d, token, n=1, timeout=75):
    def check():
        rows = replies(d)
        return len(rows) == n and rows[-1]["done"] and token in rows[-1]["text"] and not els(d, STOP)

    wait(d, check, token, timeout)
    print("finished", n, token, flush=True)


def release(d, name):
    if not visible(d, "[data-testid=host-drawer]"):
        click(d, CAP)
    row = wait(d, lambda: visible(d, "[data-testid^=host-row-]", name), "host " + name)
    el(row, "[data-testid^=host-release-]").click()
    start = time.monotonic()

    def confirm():
        button = visible(
            d, "[role=alertdialog] button,[role=dialog]:not([data-testid=host-drawer]) button", "释放"
        )
        if button:
            button.click()
            return time.monotonic()
        if not visible(d, "[data-testid^=host-row-]", name) or state(d, name) in ("releasing", None):
            return start

    when = wait(d, confirm, "release confirm")
    if visible(d, "[data-testid=host-drawer]"):
        el(d, "body").send_keys(Keys.ESCAPE)
    return when


def t16(d):
    ws = workspace(d, "T16-FastWS")
    ms = d.execute_script("return window.measure.ms")
    record(hydration_ms=ms)
    result = d.execute_async_script(
        """
      const url='/api/workspaces/'+arguments[0]+'/agent-sessions', done=arguments[1];
      async function run(){
        let t=performance.now();
        const first=(await (await fetch(url)).json()).sessions[0].id;
        const list=performance.now()-t;
        t=performance.now();
        const overview=await fetch('/api/sandbox/overview');
        await overview.json();
        const ov=performance.now()-t;
        const calls=Array.from({length:6},async (_,i)=>{
          const r=await fetch(i===5?url+'/'+first:url,{method:i===5?'PATCH':'POST',
            headers:{'Content-Type':'application/json'},body:i===5?'{"name":"Renamed16"}':'{}'});
          return r.status;
        });
        return {list_ms:list, overview_ms:ov, overview_status:overview.status,
                statuses:await Promise.all(calls),first};
      }
      run().then(done,e=>done({error:String(e)}))
    """,
        ws,
    )
    record(**result)
    assert result["statuses"] == [201] * 5 + [200] and result["overview_status"] == 200
    d.refresh()
    ready(d)
    names = [r["title"] for r in rail(d)]
    record(names=names)
    assert len(set(names)) == len(names) == 6 and "Renamed16" in names
    assert ms is not None and ms < 1000


def t19(d):
    workspace(d, "T19")
    name = rename(d, "T19-KillRecover")
    send(
        d,
        "请严格分两步执行。先用 bash 工具运行 echo STEP1_SAVED_991，立刻用一句中文汇报输出 STEP1_SAVED_991。然后再单独用 bash 工具运行 sleep 45 && echo STEP2_END。",
    )
    wait(
        d,
        lambda: els(d, STOP) and any("STEP1_SAVED_991" in r["full"] for r in replies(d)),
        "first step",
        80,
    )
    click(d, CAP)
    sid = wait(d, lambda: visible(d, "[data-testid^=host-row-]", name), name).get_attribute("data-testid")[9:]
    assert re.fullmatch(r"[\w-]+", sid)
    match = containers("--filter", f"label=innoscale.sandbox.session={sid}")
    assert len(match) == 1, match
    cid = match[0]
    wait(d, lambda: re.search(r"(?m)\s+sleep 45\s*$", docker("top", cid)), "step 2 running", 15)
    time.sleep(4)
    assert els(d, STOP) and "sleep 45" in docker("top", cid)
    record(killed=cid, session=sid)
    docker("rm", "-f", cid)
    time.sleep(1.5)
    d.refresh()
    wait(d, lambda: visible(d, COLD) and replies(d), "crash history", 35)
    old = replies(d)[0]
    record(step1_saved="STEP1_SAVED_991" in old["full"], interrupted=old["interrupted"])
    assert re.search(r"echo STEP1_SAVED_991\s*STEP1_SAVED_991", old["full"])
    assert not old["conclusion"] and old["interrupted"]
    send(d, "不要使用工具，只回复 T19_RECOVER_OK")
    finish(d, "T19_RECOVER_OK", 2)
    old, new = replies(d)
    assert not old["conclusion"] and old["interrupted"] and new["conclusion"]


def network(d):
    return [json.loads(r["message"])["message"] for r in d.get_log("performance")]


def t75f(d):
    """Queue, cancel, resubmit, watch the yield, then verify cold history and Gateway reads."""
    workspace(d, "T75F")
    a, b, c = [rename(d, f"T75-{letter}", i > 0) for i, letter in enumerate("DEF")]
    network(d)
    d.execute_script("""
        window.samples=[];
        window.timer=setInterval(()=>{
          const states=[...document.querySelectorAll(arguments[0])].map(el=>
            [el.querySelector('.p21-tn').innerText.trim(),el.querySelector('[data-testid=host-dot]')?.dataset.hostState]);
          const cap=document.querySelector('[data-testid=host-capsule-count]');
          if(cap) samples.push({count:Number(cap.innerText.split('/')[0]),states:Object.fromEntries(states)});
        },100)
    """, RAIL)
    try:
        for name, expected in [(a, "D25"), (b, "E25")]:
            select(d, name)
            send(d, f'请使用 bash 工具执行 "sleep 25 && echo {expected}"，等待完成后只回复程序实际输出。')
            wait(d, lambda: state(d, name) in ("starting", "running"), name, 45)
        wait(d, lambda: all(state(d, title) == "running" for title in (a, b)), "two busy", 60)
        select(d, c)
        prompt = "不使用任何工具，只回复 F-OK"
        send(d, prompt)
        wait(d, lambda: state(d, c) == "queued", "queued")
        click(d, "[data-testid=quota-footer] button", "取消排队")
        wait(d, lambda: not state(d, c) and visible(d, COLD), "cancel")
        assert el(d, COLD).get_property("value") == prompt
        el(d, COLD).send_keys(Keys.ENTER)
        wait(d, lambda: state(d, c) == "queued", "requeued")
        select(d, a)
        select(d, c)
        assert state(d, c) == "queued"
        # Keep the original owner visible as the broker yields the slot.
        select(d, a)
        wait(d, lambda: state(d, c) in ("starting", "running", "idle"), "promoted", 100)
        for name, expected in [(c, "F-OK"), (a, "D25"), (b, "E25")]:
            select(d, name)
            finish(d, expected)
        for name in (a, b, c):
            if state(d, name) in ("idle", "running", "sleeping"):
                wait(d, lambda: state(d, name) != "running", "settled")
                release(d, name)
                wait(d, lambda: not state(d, name), "released")
        for name, expected in [(a, "D25"), (b, "E25"), (c, "F-OK")]:
            select(d, name)
            wait(d, lambda: visible(d, COLD), "cold")
            finish(d, expected)
    finally:
        samples = d.execute_script("clearInterval(window.timer); return window.samples")
        states = []
        for sample in samples:
            status = sample["states"].get(c)
            if not states or status != states[-1]:
                states.append(status)
        bad = [s for s in samples if s["count"] > 2 or s["count"] != sum(
            v in ("running", "idle", "starting") for v in s["states"].values())]
        reads = [e["params"]["response"] for e in network(d) if e["method"] == "Network.responseReceived"
                 and re.search(r"/api/opencode/api/session/[^/]+/message(?:\?|$)", e["params"]["response"]["url"])]
        record(samples=len(samples), mismatches=len(bad), transitions=states,
               reads=[int(r["status"]) for r in reads])
    assert samples and not bad and reads and all(r["status"] in (200, 204) for r in reads)
    assert "queued" in states and "running" in states and "idle" not in states[:states.index("running")]


def t17(d):
    workspace(d, "T17")
    a, b, c = [rename(d, "T17-" + str(i), i > 1) for i in range(1, 4)]
    mirror = browser("mirror", d)
    for title in (a, b):
        select(d, title)
        send(d, "不用工具，只回复 " + title)
        finish(d, title)
        wait(d, lambda title=title: state(d, title) == "idle", title + " idle")
    wait(
        mirror,
        lambda: (
            state(mirror, a) == state(mirror, b) == "idle"
            and el(mirror, "[data-testid=host-capsule-count]").text == "2/2"
        ),
        "mirror idle",
        6,
    )
    select(d, c)
    for tab in (d, mirror):
        tab.execute_script("""
          window.samples=[];
          window.sampling=setInterval(()=>{
            const states=[...document.querySelectorAll('.rail-section-list [data-testid=host-dot]')]
              .map(e=>e.dataset.hostState);
            const count=Number(document.querySelector('[data-testid=host-capsule-count]').innerText.split('/')[0]);
            const slots=states.filter(s=>['running','idle','starting'].includes(s)).length;
            samples.push({states,count,slots,at:Date.now()});
          },100)
        """)
    send(d, "不用工具，只回复 T17_THREE")
    time.sleep(10)
    for key, tab in [("A", d), ("B", mirror)]:
        samples = tab.execute_script("clearInterval(sampling);return samples")
        bad = [s for s in samples if s["slots"] > 2 or s["count"] != s["slots"]]
        record(
            **{
                key: {
                    "n": len(samples),
                    "max": max(s["slots"] for s in samples),
                    "mismatches": len(bad),
                    "first": bad[:2],
                }
            }
        )
    finish(d, "T17_THREE")
    select(mirror, c)
    wait(mirror, lambda: visible(mirror, LIVE), "mirror live")
    send(d, "请使用 bash 执行 sleep 30 然后只回复 T17_DONE")
    changes = []

    def mirror_running():
        current = [state(d, c), state(mirror, c), bool(els(mirror, STOP))]
        if not changes or current != changes[-1]:
            changes.append(current)
        return current[1] == "running" and current[2]

    try:
        wait(mirror, mirror_running, "mirror running")
    finally:
        record(running_transitions=changes)
    when = release(d, c)
    wait(
        mirror,
        lambda: state(mirror, c) not in ("idle", "running", "starting") and not els(mirror, LIVE),
        "mirror released",
        10,
    )
    elapsed = round((time.monotonic() - when) * 1000)
    record(sync_ms=elapsed)
    wait(mirror, lambda: visible(mirror, COLD), "mirror cold")
    time.sleep(1)
    events = network(mirror)
    ids = {
        e["params"]["requestId"]
        for e in events
        if e["method"] == "Network.requestWillBeSent"
        and e["params"]["request"]["url"] == BASE + "/api/sandbox/events"
    }
    frames = [
        e
        for e in events
        if e["method"] == "Network.eventSourceMessageReceived" and e["params"]["requestId"] in ids
    ]
    time.sleep(20)
    polls = sum(
        e["method"] == "Network.requestWillBeSent"
        and e["params"]["request"]["url"] == BASE + "/api/sandbox/overview"
        for e in network(mirror)
    )
    record(streams=len(ids), frames=len(frames), idle_polls=polls)
    assert elapsed <= 1500 and len(ids) == 1 and frames and polls <= 2
    assert all(metrics[k]["n"] >= 95 and not metrics[k]["mismatches"] for k in ("A", "B"))


def t20(d):
    workspace(d, "T20")
    name = rename(d, "T20-LongAndUpload")
    sample = OUT / "sample_t20.csv"
    sample.write_bytes(b"gene,value\nGENE_X,42.5\n")
    el(d, "[data-testid=workspace-csv]").send_keys(str(sample))
    wait(d, lambda: visible(d, "[data-sonner-toast]", "已保存到工作区：sample_t20.csv"), "CSV upload", 8)
    for i in range(1, 11):
        if i == 1:
            prompt = "请记住本实验的唯一研究代号 OMEGA-204。不用工具，只回复 已记住 OMEGA-204"
        elif i == 10:
            prompt = "第10轮确认：不用工具，只回复第1轮约定的研究代号"
        else:
            prompt = f"这是第{i}轮记录，不用工具，只回复 R{i}_OK"
        send(d, prompt)
        finish(d, "OMEGA-204" if i in (1, 10) else f"R{i}_OK", i)
    wait(d, lambda: state(d, name) == "idle" and all(r.get("usage") for r in replies(d)), "10 usage labels")

    def history():
        return (
            [(r.get("usage"), r.get("tokens")) for r in replies(d)[:10]],
            [el(e, ".oc-chat-ask").text for e in els(d, ".oc-chat-row-user")[:10]],
        )

    before = history()
    assert len({t for _, t in before[0] if t}) > 1
    record(usage_before=before[0])
    first = containers()
    assert len(first) == 1
    release(d, name)
    wait(d, lambda: visible(d, COLD) and not containers(), "released")
    d.refresh()
    wait(
        d,
        lambda: visible(d, COLD) and len(replies(d)) == 10 and all(r.get("usage") for r in replies(d)),
        "10 cold replies",
    )
    record(usage_cold=history()[0])
    assert before == history()
    start = time.monotonic()
    send(d, "使用 bash 工具读取工作目录下 sample_t20.csv 中 GENE_X 的值，并同时复述第1轮约定的研究代号。")
    wait(d, lambda: visible(d, LIVE), "rebuilt", 60)
    record(rebuild_s=round(time.monotonic() - start, 2))
    finish(d, "42.5", 11, 100)
    wait(d, lambda: state(d, name) == "idle", "round 11 settled")
    wait(d, lambda: all(r.get("usage") for r in replies(d)), "11 usages")
    rows = replies(d)
    record(final=rows[-1]["text"][-400:], usage_after=history()[0])
    assert "OMEGA-204" in rows[-1]["text"] and before == history()
    assert all(("OMEGA-204" if i in (1, 10) else f"R{i}_OK") in r["text"] for i, r in enumerate(rows[:10], 1))
    assert len(containers()) == 1 and first != containers()


def t18(d):
    bob = browser("bob")
    charlie = browser("charlie")
    users = {d: "Alice", bob: "Bob", charlie: "Charlie"}
    for user, title in users.items():
        workspace(user, "T18-" + title)
        rename(user, title + "-1")
        if user != charlie:
            rename(user, title + "-2", True)
            select(user, title + "-1")
    long = "请务必调用 bash 工具执行 sleep 30 && echo WAIT_DONE，等命令完成再回复。"
    send(d, long)
    wait(d, lambda: state(d, "Alice-1") in ("running", "starting"), "Alice-1 accepted")
    select(d, "Alice-2")
    send(d, long)
    send(bob, long)
    wait(
        d,
        lambda: (
            all(state(d, n) == "running" for n in ("Alice-1", "Alice-2")) and state(bob, "Bob-1") == "running"
        ),
        "3 active hosts",
        45,
    )
    select(bob, "Bob-2")
    for user in (bob, charlie):
        user.execute_script("""
          window.trace=[];
          const sample=()=>{
            if (document.querySelector('.oc-chat-row-assistant .oc-chat-actionbar') &&
                !document.querySelector('.oc-chat-stop')) window.finishedAt ??= Date.now();
            const active=document.querySelector('.rail-section-list .p21-t.cur [data-testid=host-dot]');
            const state=active?.dataset.hostState;
            if (state && state!==trace.at(-1)?.state) trace.push({state,at:Date.now()});
          };
          new MutationObserver(sample).observe(document.body,{attributes:true,childList:true,subtree:true});
        """)
    send(bob, "不用工具，只回复 BOB_Q1")
    wait(bob, lambda: state(bob, "Bob-2") == "queued" and "平台" in el(bob, "body").text, "Bob queued", 10)
    time.sleep(2)
    send(charlie, "不用工具，只回复 CHARLIE_Q2")
    wait(
        charlie,
        lambda: state(charlie, "Charlie-1") == "queued" and "前方还有 1 个任务" in el(charlie, "body").text,
        "Charlie second",
        10,
    )
    assert state(bob, "Bob-2") == "queued"
    record(queue=["Bob", "Charlie"])
    frames = {}
    for user in users:
        click(user, CAP)
        wait(user, lambda user=user: visible(user, "[data-testid=host-drawer]"), "drawer")
        frames[user] = [
            json.loads(e["params"]["data"])
            for e in network(user)
            if e["method"] == "Network.eventSourceMessageReceived" and e["params"]["eventName"] == "overview"
        ]
        assert frames[user]

    def ids(snapshots):
        return {r["productSessionId"] for s in snapshots for r in s["hosts"] + s.get("queue", [])}

    for user, title in users.items():
        page = el(user, "body").text + d_for_drawer(user) + json.dumps(frames[user])
        for other, foreign in users.items():
            if title != foreign:
                assert foreign + "-" not in page and not any(sid in page for sid in ids(frames[other]))
        if user != d:
            el(user, "body").send_keys(Keys.ESCAPE)
    assert frames[bob][-1]["queue"][0]["aheadCount"] == 0
    assert frames[charlie][-1]["queue"][0]["aheadCount"] == 1
    assert frames[d][-1]["platform"]["activeCount"] == 3 and frames[d][-1]["platform"]["limit"] == 3
    release(d, "Alice-1")
    finish(bob, "BOB_Q1", timeout=90)
    finish(charlie, "CHARLIE_Q2", timeout=90)

    def admitted(user):
        trace = user.execute_script("return window.trace")
        record(**{users[user]: trace})
        return next(item["at"] for item in trace if item["state"] in ("starting", "running"))

    assert admitted(bob) < admitted(charlie)
    done = [user.execute_script("return window.finishedAt") for user in (bob, charlie)]
    record(completion_ms=done)
    assert done[0] < done[1]


def d_for_drawer(d):
    return el(d, "[data-testid=host-drawer]").get_attribute("outerHTML")


def release_refresh(d, name):
    release(d, name)
    wait(d, lambda: "0/2" in el(d, CAP).text.replace(" ", ""), "released")
    d.refresh()
    wait(d, lambda: visible(d, COLD) and replies(d), "cold history", 35)
    wait(d, lambda: not containers() and not state(d, name), "release cleanup")


def t13(d):
    stop_and_resume(d, early=False)


def t13stress(d):
    """Stop with visible prose, refresh immediately, release, then check UI and stored history."""
    ws = workspace(d, "T13-stress")
    trials = []
    for i in range(10):
        name = rename(d, f"Stop-{i + 1}", i > 0)
        marker = f"R{i + 1}OK"
        send(d, f"先输出一段以 {marker} 开头的文字简短解释圆面积公式，然后调用 bash 执行 sleep 35，最后详细解释积分。")
        wait(d, lambda: visible(d, STOP) and visible(d, ".oc-chat-row-assistant .oc-chat-prose", marker),
             "streaming prose", 70)
        start = time.monotonic()
        click(d, STOP)
        wait(d, lambda: replies(d) and replies(d)[0]["interrupted"], "stop acknowledged")
        d.refresh()
        ready(d)
        click(d, CAP)
        row = wait(d, lambda: visible(d, "[data-testid^=host-row-]", name), "own host")
        sid = row.get_attribute("data-testid")[9:]
        when = release(d, name)
        wait(d, lambda: not state(d, name) and not containers(), "released", 60)
        d.refresh()
        ready(d)
        wait(d, lambda: visible(d, COLD) and els(d, ".oc-chat-row-user"), "cold", 40)
        snapshot = d.execute_async_script("""
            const [ws,sid,marker,done]=arguments;
            fetch('/api/workspaces/'+encodeURIComponent(ws)+'/agent-sessions/'+encodeURIComponent(sid),
              {cache:'no-store'}).then(async r=>{
                const rows=(await r.json()).opencode?.messages ?? [];
                done({http:r.status,types:rows.map(m=>m.type),partial:rows.some(m=>
                  m.type==='assistant' && JSON.stringify(m).includes(marker))});
              }).catch(()=>done({http:0}));
        """, ws, sid, marker)
        rows = replies(d)
        ui = bool(rows and rows[0]["interrupted"] and not rows[0]["conclusion"] and marker in rows[0]["text"])
        trials.append({"trial": i + 1, "release_ms": round((when - start) * 1000), "ui": ui, **snapshot})
        print(trials[-1], flush=True)
        if not ui:
            d.save_screenshot(str(OUT / f"t13stress-{i + 1}.png"))
    record(trials=trials)
    assert all(t["http"] == 200 and t["partial"] and t["ui"] for t in trials)


def t13early(d):
    stop_and_resume(d, early=True)


def stop_and_resume(d, early):
    workspace(d, "T13-Early" if early else "T13")
    other = rename(d, "T13-Other")
    name = rename(d, "T13-StopPersist", True)
    if early:
        send(
            d,
            "不用工具，请详细列出20个常见几何图形及其数学定义、面积/体积公式和至少一个科研应用案例，每个图形写完整一段。",
        )
        wait(d, lambda: visible(d, LIVE) and visible(d, STOP), "runtime accepted", 50)
        time.sleep(2)
    else:
        send(
            d,
            "请严格依次执行，先发一段以“几何研究”开头的文本解释圆的面积公式。然后调用 bash 工具执行 sleep 40。命令结束后详细列出20个常见几何图形及其数学定义、面积/体积公式和科研应用案例。",
        )
        wait(d, lambda: replies(d) and "几何研究" in replies(d)[0]["text"] and visible(d, STOP), "prose", 60)
        (cid,) = containers()
        wait(d, lambda: "sleep 40" in docker("top", cid), "tool executing")
    click(d, STOP)

    def stopped(stage):
        def check():
            rows = replies(d)
            return (
                rows
                and rows[0]["interrupted"]
                and (early or "几何研究" in rows[0]["text"])
                and not els(d, STOP)
            )

        wait(d, check, stage)
        row = replies(d)[0]
        assert not row["conclusion"] and "已停止" in row["text"]
        record(**{stage: "interrupted" if early else "interrupted + partial text"})

    stopped("stop")
    d.refresh()
    wait(d, lambda: visible(d, LIVE), "live")
    stopped("refresh")
    select(d, other)
    wait(d, lambda: visible(d, COLD), "other session")
    select(d, name)
    stopped("switch")
    release_refresh(d, name)
    stopped("cold")
    send(d, "不用工具，只回复 T13_RESUME_OK")
    finish(d, "T13_RESUME_OK", 2)
    stopped("resume")
    assert replies(d)[1]["conclusion"] and not replies(d)[1]["interrupted"]


def t12(d):
    workspace(d, "T12")
    name = rename(d, "T12-Billing")
    # Use one browser clock for Enter, chat readiness, and visible model text.
    d.execute_script("""
      window.coldTiming = {};
      document.addEventListener('keydown', function sent(e) {
        if (e.key !== 'Enter') return;
        document.removeEventListener('keydown', sent, true);
        const m = window.coldTiming;
        const start = performance.now();
        const obs = new MutationObserver(() => {
          if (document.querySelector('[data-testid=opencode-chat]'))
            m.chat_ms ??= Math.round(performance.now()-start);
          if (document.querySelector('.oc-chat-row-assistant .oc-chat-prose')?.innerText.trim()) {
            m.text_ms = Math.round(performance.now()-start);
            obs.disconnect();
          }
        });
        obs.observe(document.body, {subtree:true,childList:true,characterData:true,attributes:true});
      },true);
    """)

    def usage(n):
        def read():
            rows = replies(d)
            return len(rows) == n and all(r["usage"] for r in rows) and [r["usage"] for r in rows]

        return wait(d, read, "usage")

    send(
        d,
        "记住样本代号松石483，数值17，并用一段约120字的说明解释为什么记录对照组基线数值很重要，不调用工具。",
    )
    finish(d, "基线")
    first = usage(1)
    click(d, CAP)
    sid = wait(d, lambda: visible(d, "[data-testid^=host-row-]", name), name).get_attribute("data-testid")[9:]
    assert re.fullmatch(r"[\w-]+", sid)
    el(d, "body").send_keys(Keys.ESCAPE)
    timing = d.execute_script("return window.coldTiming")
    match = containers("--filter", f"label=innoscale.sandbox.session={sid}")
    if len(match) == 1:
        meta = json.loads(docker("inspect", "--format",
            '{"created":"{{.Created}}","started":"{{.State.StartedAt}}"}', match[0]))
        timing["container_ms"] = round((datetime.fromisoformat(meta["started"]) -
                                        datetime.fromisoformat(meta["created"])).total_seconds() * 1000)
    record(cold_timing=timing)
    send(d, "把首轮数值加6，只回复代号和结果，不用工具。")
    finish(d, "松石483", 2)
    assert "23" in replies(d)[1]["text"]
    before = usage(2)
    record(before=before)
    assert first == before[:1]
    release_refresh(d, name)
    cold = usage(2)
    record(cold=cold)
    assert cold == before and "23" in replies(d)[1]["text"]
    send(d, "仅回复首轮代号和第二轮结果乘2，不用工具。")
    wait(d, lambda: visible(d, "[data-testid=context-bridged-notice]"), "bridge", 45)
    finish(d, "松石483", 3)
    assert "46" in replies(d)[2]["text"]
    after = usage(3)
    record(after=after)
    assert after[:2] == before
    network(d)
    d.refresh()
    reload_usage = usage(3)
    record(reload=reload_usage)
    assert reload_usage == after
    # UI token estimates precede asynchronous gateway settlement. Observe
    # the application's own billing polls until both sandboxes are present.
    pending = set()

    def settled():
        for e in network(d):
            params = e["params"]
            if (
                e["method"] == "Network.responseReceived"
                and "/api/billing/session-usage?sessions=" in params["response"]["url"]
            ):
                assert params["response"]["status"] == 200
                pending.add(params["requestId"])
            if e["method"] == "Network.loadingFinished" and params["requestId"] in pending:
                pending.remove(params["requestId"])
                body = d.execute_cdp_cmd("Network.getResponseBody", {"requestId": params["requestId"]})
                payload = json.loads(body["body"])
                if len(payload["turns"]) >= 3:
                    return payload

    data = wait(d, settled, "three ledger rows from billing polling", 20)
    product = d.execute_async_script("""
      const [id, done] = arguments;
      fetch('/api/billing/session-usage?productSessionId='+encodeURIComponent(id))
        .then(r => r.json()).then(done, () => done(null));
    """, sid)
    assert product and product.get("bySession") == data["bySession"], product
    record(product_ledger_rows=len(product["turns"]))
    groups = sorted(data["bySession"].values(), key=len, reverse=True)
    assert list(map(len, groups)) == [2, 1]
    turns = [*reversed(groups[0]), *groups[1]]
    record(billing=turns)
    assert [float(re.search(r"[\d.]+", u)[0]) for u in after] == [t["credits"] for t in turns]
    assert usage(3) == after


def t14(d):
    import base64

    ws = workspace(d, "T14")
    a = rename(d, "T14-A")
    prompt = "用 bash 工具运行 sh 命令 'echo T14_FILE_OK > t14.txt && cat t14.txt'，然后只回复 T14_FILE_OK"

    def restored():
        finish(d, "T14_FILE_OK")
        assert prompt in el(d, ".oc-chat-row-user").text
        assert not els(d, ".oc-chat-empty")

    for renamed in (False, True):
        if renamed:
            name = rename(d, "T14-B", True)
        else:
            click(d, ".rail-section-add[aria-label=新建对话任务]")
            wait(d, lambda: len(rail(d)) == 2, "second row")
            name = next(r["title"] for r in rail(d) if r["active"])
        target = visible(d, RAIL, a)
        d.execute_script(
            """
            window.switchMs=null;
            const obs=new MutationObserver(()=>{
                if(!document.querySelector('.oc-chat-row-user')?.innerText.includes('T14_FILE_OK'))return;
                window.appeared=performance.now(); obs.disconnect();
            });
            obs.observe(document.body,{childList:true,subtree:true,characterData:true});
            arguments[0].addEventListener('click',()=>window.switchMs=performance.now()-window.appeared,
                {capture:true,once:true});
        """,
            target,
        )
        send(d, prompt)
        wait(d, lambda: d.execute_script("return !!window.appeared"), "user message")
        target.click()
        delay = d.execute_script("return window.switchMs")
        record(**{("renamed" if renamed else "default") + "_switch_ms": delay})
        assert 0 <= delay <= 300 and any(r["active"] and r["title"] == a for r in rail(d))
        wait(d, lambda: any(r["state"] == "idle" for r in rail(d)), "background completion", 90)
        name = next(r["title"] for r in rail(d) if r["state"] == "idle")
        select(d, name)
        restored()
        d.refresh()
        restored()
        click(d, CAP)
        sid = visible(d, "[data-testid^=host-row-]", name).get_attribute("data-testid")[9:]
        release_refresh(d, name)
        restored()
        select(d, a)
        wait(d, lambda: visible(d, COLD) and not replies(d), "empty control")

    url = BASE + "/api/workspaces/" + ws + "/agent-sessions/" + sid
    dev, conn = d.start_devtools()
    failed = []

    def intercept(event):
        if event.request.method == "GET" and event.request.url.split("?")[0] == url:
            failed.append(event.request.url)
            conn.execute(
                dev.fetch.fulfill_request(
                    event.request_id, 500, body=base64.b64encode(b'{"error":"T14"}').decode()
                )
            )
        else:
            conn.execute(dev.fetch.continue_request(event.request_id))

    conn.add_callback(dev.fetch.RequestPaused, intercept)
    conn.execute(dev.fetch.enable(patterns=[dev.fetch.RequestPattern(url_pattern=url + "*")]))
    try:
        select(d, name)
        wait(d, lambda: visible(d, "[data-testid=chat-history-error]"), "500 error")
        assert failed and visible(d, "[data-testid=chat-history-retry]") and not els(d, ".oc-chat-empty")
        record(injected_500=len(failed))
    finally:
        conn.execute(dev.fetch.disable())
    click(d, "[data-testid=chat-history-retry]")
    restored()
    assert not els(d, "[data-testid=chat-history-error]")
    severe = [m["message"] for m in d.get_log("browser") if m["level"] == "SEVERE"]
    assert all(m.startswith(url) and "500" in m for m in severe), severe
    record(recovered=True, expected_errors=len(severe))


def t15(d):
    ws = workspace(d, "T15-WS1")
    a, b = rename(d, "T15-A"), rename(d, "T15-B", True)
    alpha, beta = "未发送草稿_T15A_Alpha", "未发送草稿_T15B_Beta"

    def draft(value):
        def check():
            box = visible(d, COLD + "," + LIVE + " textarea[aria-label=输入消息]")
            return box and box.get_property("value") == value and box

        return wait(d, check, "draft " + value)

    select(d, a)
    draft("").send_keys(alpha)
    select(d, b)
    draft("").send_keys(beta)
    select(d, a)
    draft(alpha)
    workspace(d, "T15-WS2")
    draft("")
    d.get(BASE + "/workspace/" + ws)
    ready(d)
    select(d, a)
    draft(alpha)
    d.refresh()
    ready(d)
    draft(alpha).send_keys(Keys.ENTER)
    wait(d, lambda: replies(d) and replies(d)[0]["done"] and not els(d, STOP), "submitted", 80)
    d.refresh()
    wait(d, lambda: visible(d, ".oc-chat-row-user", alpha), "sent message")
    draft("")
    select(d, b)
    draft(beta)
    record(isolated=True, cleared=True)
    select(d, a)
    before = len(rail(d))
    add = ".rail-section-add[aria-label=新建对话任务]"
    click(d, add)
    wait(d, lambda: len(rail(d)) == before + 1 and visible(d, COLD), "new empty")
    webdriver.ActionChains(d).click(el(d, add)).click().click().perform()
    time.sleep(1)
    count = len(rail(d))
    d.refresh()
    ready(d)
    record(existing=before, after_clicks=count, after_refresh=len(rail(d)))
    assert before + 1 == count == len(rail(d))


def audit(test):
    drivers.clear()
    metrics.clear()
    assert not containers(), "isolated fixture must start empty"
    since = datetime.now(UTC).isoformat()
    ok = False
    try:
        globals()[test](browser("alice"))
        ok = True
    except Exception:  # noqa: BLE001 - capture the failed UI for every WebDriver or assertion failure
        traceback.print_exc()
        for user, d in drivers.items():
            print(user, d.current_url, el(d, "body").text[-1100:], rail(d))
            d.save_screenshot(str(OUT / f"{test}-{user}.png"))
    finally:
        for user, d in drivers.items():
            try:
                if user != "mirror" and containers():
                    d.refresh()
                    ready(d)
                    for entry in rail(d):
                        if entry["state"] in ("starting", "running", "idle", "paused"):
                            release(d, entry["title"])
                            wait(d, lambda d=d, name=entry["title"]: not state(d, name), "cleanup")
                errors = [m["message"][:250] for m in d.get_log("browser") if m["level"] == "SEVERE"]
                record(**{user + "_errors": errors})
                ok &= not errors
            except Exception:  # noqa: BLE001 - continue closing other browsers after cleanup errors
                traceback.print_exc()
                ok = False
            finally:
                d.quit()
        logs = docker("logs", "--since", since, API)
        errors = [
            x[:200]
            for x in logs.splitlines()
            if re.search(r'"level":(?:50|60)|uncaught|unhandledrejection', x, re.IGNORECASE)
        ]
        if test == "t20":
            settlements = [
                json.loads(line) for line in logs.splitlines() if '"msg":"gateway turn settled"' in line
            ]
            groups = {}
            for item in settlements:
                groups.setdefault(item["sessionId"], []).append((item["tokens"], item["total"]))
            record(settlements=list(groups.values()))
            ok &= sorted(map(len, groups.values())) == [1, 10]
            for entries in groups.values():
                previous = 0
                for tokens, total in entries:
                    ok &= total - previous == tokens
                    previous = total
        record(api_errors=errors, leaks=containers())
        ok &= not errors and not metrics["leaks"]
        record(
            test=test,
            passed=ok,
            since=since,
            seconds=round((datetime.now(UTC) - datetime.fromisoformat(since)).total_seconds(), 2),
        )
        (OUT / (test + ".json")).write_text(
            json.dumps(metrics, ensure_ascii=False, indent=2), encoding="utf8"
        )
    return ok


def capacity(n, *, build=False):
    if n == 3 or build:
        assert not containers()
    compose = ["docker", "compose", "-p", "innoscale-t16", "--env-file", ".env.docker.local"]
    for file in (
        "docker-compose.yml",
        "docker-compose.local.yml",
        "docker-compose.gateway.local.yml",
        str(Path(__file__).with_suffix(".yml")),
    ):
        compose.extend(["-f", file])
    env = dict(
        os.environ,
        T16_CAP=str(n),
        T16_ROOT=ROOT.as_posix(),
        INNOSCALE_PLATFORM="linux/amd64",
        HOST_WORKSPACE_PATH="./.runtime/t16/workspace",
    )
    env.setdefault("BASE_IMAGE", "localhost/innoscale-base:24.04-node24.22.3")
    env.setdefault("NGINX_IMAGE", "nginx:stable-alpine")
    subprocess.run(
        [*compose, "up", "-d", "--build" if build else "--no-build", "gateway"],
        cwd=ROOT,
        env=env,
        check=True,
    )
    docker("exec", "innoscale-t16-gateway-1", "nginx", "-s", "reload")
    time.sleep(4)
    assert docker("exec", API, "printenv", "SANDBOX_MAX_INSTANCES") == str(n)


def run(test):
    if test != "t18":
        return audit(test)
    assert not containers(), "capacity test requires a dedicated empty fixture"
    try:
        capacity(3)
        return audit(test)
    finally:
        capacity(20)


def check_fixture():
    local = (ROOT / ".env.docker.local").read_text(encoding="utf-8-sig", errors="replace")
    if not re.search(r"(?m)^DATABASE_URL=mysql://[^\n]+@mysql:3306/innoscale$", local):
        raise RuntimeError("Expected the local mock MySQL service")
    if not re.search(r"(?m)^COS_BUCKET=innoscale-agent-history-daily-", local):
        raise RuntimeError("Expected the daily history bucket")
    (OUT / "workspace").mkdir(parents=True, exist_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--build", action="store_true", help="Build the isolated local mock fixture before testing"
    )
    parser.add_argument(
        "tests",
        nargs="+",
        choices=["t12", "t13", "t13early", "t13stress", "t14", "t15", "t16", "t17", "t18", "t19", "t20", "t75f"],
    )
    args = parser.parse_args()
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    check_fixture()
    if args.build:
        capacity(20, build=True)
    results = [run(t) for t in args.tests]
    sys.exit(0 if all(results) else 1)
