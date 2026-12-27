# 对话生命周期 · Selenium 端到端验收

对照 [`docs/acceptance/对话生命周期验收.md`](../../docs/acceptance/对话生命周期验收.md) **用户场景 U1–U24**，从**浏览器交互**验收本地 Daily 栈（`http://127.0.0.1:3000`）。

本目录提供部分场景的自动化入口。按[场景与自动化索引](../../docs/acceptance/对话生命周期验收.md#3-场景与自动化索引)补足未覆盖步骤，记录真实界面与探针的区别。

## 剧本覆盖

| 文件 | 场景 | 说明 |
|---|---|---|
| `tests/test_00_stack_probe.py` | 栈探针 | 不需登录；入口 200、`/api/auth/me` 无 cookie → 401 |
| `tests/test_01_happy_path.py` | **U1** 快乐路径 | 新建 cold → continue → Gateway prompt → 刷新 → release → rail 仍在 |
| `tests/test_02_recycle_resume.py` | **U5** 回收再续 | release 后 open 为 cold；再 continue |
| `tests/test_03_quota.py` | **U2 / U3** 配额 | 脚本按两台 ready 构造。另查主机忙闲，分开验证空闲让位和全忙拒绝 |
| `tests/test_04_billing.py` | **U9** 欠费 | 需 `ACCEPT_ENABLE_BILLING=1`；专用环境见 `env/`（临时清零 Credit） |
| `tests/test_05_browser_switch.py` | **U8** 换浏览器 | 清 localStorage 后 rail 仍从 COS 回显 |
| `tests/test_06_delete_session.py` | **U7** 删会话 | UI 删 rail（留至少一条）后旧 runtime 不再 ready |
| `tests/test_07_drift.py` | **U10** 漂移 | 需 `ACCEPT_ENABLE_DRIFT=1`；本地 Docker 沙箱标签已够用，见 `env/` |

欠费 / 漂移仅限[隔离的专用测试环境](env/README.md)（`setup-billing-zero.ps1`、`run-optional.ps1`）。

缺登录环境时相关用例 **SKIP**，记「未执行」，不记功能失败（与验收文档一致）。

## 前置

1. 本地已 `scripts/docker-up-local.ps1` / `.sh`，入口 [http://127.0.0.1:3000](http://127.0.0.1:3000)
2. Python 3.10+（推荐 3.12/3.13；本机用 `py -3`）
3. Edge（默认，Windows）或 Chrome；Selenium Manager 自动拉驱动
4. 登录二选一：
   - `ACCEPT_EMAIL` + `ACCEPT_PASSWORD`（走 Keycloak iframe）
   - `ACCEPT_COOKIE`（`INNOSCALE_session=...; INNOSCALE_session_sig=...`，DevTools → Network 复制，**勿提交**）

## 运行

```powershell
cd accept/dialogue-lifecycle-selenium
$env:ACCEPT_EMAIL = "you@example.com"
$env:ACCEPT_PASSWORD = "***"
# 可选：$env:ACCEPT_COOKIE = "INNOSCALE_session=...; INNOSCALE_session_sig=..."
# 可选：$env:ACCEPT_HEADLESS = "0"   # 看浏览器
# 可选：$env:ACCEPT_BROWSER = "chrome"
.\run.ps1
.\run.ps1 -Marker happy
```

```bash
cd accept/dialogue-lifecycle-selenium
export ACCEPT_EMAIL=you@example.com ACCEPT_PASSWORD='***'
./run.sh
./run.sh happy
```

证据 JSON 写在 `reports/`；HTML 报告为 `reports/report.html`。

## 环境变量

| 变量 | 默认 | 含义 |
|---|---|---|
| `ACCEPT_BASE_URL` | `http://127.0.0.1:3000` | 本地 gateway |
| `ACCEPT_EMAIL` / `ACCEPT_PASSWORD` | 空 | UI 登录 |
| `ACCEPT_COOKIE` | 空 | 注入会话 cookie |
| `ACCEPT_HEADLESS` | `1` | 无头 |
| `ACCEPT_BROWSER` | `edge`（Win）/ `chrome`（sh） | 浏览器 |
| `ACCEPT_COLD_READY_TIMEOUT_S` | `90` | cold continue → ready |
| `ACCEPT_SKIP_PROMPT` | 未设 | `1` 跳过 Gateway 发 prompt |
| `SANDBOX_CHECKPOINTS` | `off` | 非 `off` 时 release 带 `force:true` |
| `ACCEPT_ENABLE_BILLING` | 未设 | `1` 才跑欠费用例 |
| `ACCEPT_ENABLE_DRIFT` | 未设 | `1` 才跑杀容器漂移用例 |
| `WORKSPACE_ID` | 空 | 固定工作区；空则用登录后 URL |

## 与现有脚本的关系

- `scripts/accept-opencode-i5.mjs` / `accept-opencode-perf.mjs`：纯 HTTP，仍可单独用。
- 本目录补的是**交互侧**检查：rail、cold 面板、continue 按钮、配额/计费卡片、删除确认。
- 功能基线单测仍按主文档：`npm --prefix apps/api test`、`npm --prefix apps/web test`。
