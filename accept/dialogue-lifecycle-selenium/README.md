# 对话生命周期 · Selenium 端到端验收

对照 [`docs/对话生命周期验收.md`](../../docs/对话生命周期验收.md) **用户场景 U1–U59**（自动化覆盖见下表），从**浏览器交互**验收本地 Daily 栈（`http://127.0.0.1:3000`）或前端全栈 Mock（`VITE_API_MOCK=1`，`http://127.0.0.1:5173`）。

本目录自洽：依赖、用例、证据、运行脚本都在这里，不散落到 `scripts/` / `apps/`。

## 剧本覆盖

| 文件 | 场景 | 说明 |
|---|---|---|
| `tests/test_00_stack_probe.py` | 栈探针 | 不需登录；入口 200、`/api/auth/me` 无 cookie → 401 |
| `tests/test_01_happy_path.py` | **U1** 快乐路径 | 新建 cold → continue → Gateway prompt → 刷新 → release → rail 仍在 |
| `tests/test_02_recycle_resume.py` | **U5** 回收再续 | release 后 open 为 cold；再 continue 恢复 |
| `tests/test_03_quota.py` | **U2 / U3 / U11** 配额 | **已重写**：U2 空闲让出成功无 429；U3 双 busy 出配额卡（429），切回停掉后可再续；U11 沙箱/会话隔离 |
| `tests/test_04_billing.py` | **U9** 欠费 | 需 `ACCEPT_ENABLE_BILLING=1`；专用环境见 `env/`（临时清零 Credit；Mock 模式见 `test_11`） |
| `tests/test_05_browser_switch.py` | **U8** 换浏览器 | 清 localStorage 后 rail 仍从 COS 回显 |
| `tests/test_06_delete_session.py` | **U7** 删会话 | UI 删 rail（留至少一条）后旧 runtime 不再 ready |
| `tests/test_07_drift.py` | **U10** 漂移 | 需 `ACCEPT_ENABLE_DRIFT=1`；本地 Docker 沙箱标签已够用，见 `env/` |
| `tests/test_08_echo_and_history.py` | **U15 / U16 / U19–U22** 回显与续问 | cold 只读 COS 回显（禁自动起沙箱）、刷新/COS 种子+短 live 窗口合并、多轮追问记忆、工具过程步骤回显 |
| `tests/test_09_parallel_sessions.py` | **U17 / U18** 并排与并行 | 会话 A/B 快速切换零串台，前后台并行推理互不污染 |
| `tests/test_10_stop_and_steer.py` | **U23 / U24** 停止与插入 | 生成中点停止中断再发不误触发 steer；生成中发送弹出 steer 确认可取消或确认插入 |
| `tests/test_11_extended_lifecycle.py` | **U25–U30 + U9 Mock** 扩展生命周期 | 多标签并发同会话、12 轮长历史滚动、异常可恢复、空输入拦截/双击防重、首问自动命名/重命名回显、产物卡片预览，以及 Mock 欠费 402 卡片与恢复 |
| `tests/test_12_lifecycle_edges.py` | **U31、U33、U37–U40、U44、U45、U56** 生命周期边界 | 刷新后停止、在场时被回收、生成中删除、别处删除后本页脱离、手动命名不被覆盖、连点新建、登录过期不丢草稿、换账号不泄露缓存、COS 故障显示错误而非空列表（U39/U40 Live 可跑，其余需 Mock） |
| `tests/test_13_remaining_scenarios.py` | **U34–U36、U41、U43、U46–U51、U53、U55、U58** 剩余 14 条场景 | 休眠恢复、CDP 浏览器离线续发、同会话双标签、55 条海量 rail、切换工作区、在线停用/额度耗尽 402、回合与中断用量对账、图片附件回显、超长文本 413 还原、草稿跨会话隔离、技能表单取消与刷新、409 快照失败提示与重试、沙箱凭据替换保留上下文（U35/U36/U43/U49/U51 Live 可跑，其余需 Mock 控制面） |
| `tests/test_14_decisions.py` | **U32 / U42 / U52 / U54 / U57** 拍板落地（5 条） | Gateway 长任务 `VERY_SLOW` 自动置 `busy`/stop 恢复 `bound`（U32）、删工作区级联停沙箱并清 COS 历史（U42）、模型/智能体切换持久化及冷恢复同步（U52）、`degraded` 降级提示条展示与关闭（U54）、配额卡点击一次「重试」直连 `ready`（U57） |
| `tests/test_15_platform_and_isolation.py` | **U4 / U10 / U12 / U13 / U14** 平台隔离与稳定性（5 条） | 双会话占满时直接复用原沙箱/OC 会话（U4）、容器/AGS 漂移重建（U10 Mock `kill_sandbox`）、跨租户 401/403/404 与沙箱列表隔离（U12）、容量/熔断/禁用 503 与超时 504（U13）、中继密钥轮换后回收并平滑续聊（U14） |

欠费 / 漂移专用环境与操作：`env/README.md`（`setup-billing-zero.ps1`、`run-optional.ps1`）。

缺登录环境时相关用例 **SKIP**，记「未执行」，不记功能失败（与验收文档一致）。

## 前置

1. **方式 A（Live Daily 本地 Docker 栈）**：已跑 `scripts/docker-up-local.ps1` / `.sh`，入口 [http://127.0.0.1:3000](http://127.0.0.1:3000)
2. **方式 B（前端独立 Mock 联调）**：`VITE_API_MOCK=1 npm --prefix apps/web run dev -- --host 127.0.0.1 --port 5173`，配合 `ACCEPT_MOCK_MODE=1`
3. Python 3.10+（本机已备 `accept/dialogue-lifecycle-selenium/.venv`）
4. Edge 或 Chrome（本机推荐 `$env:ACCEPT_BROWSER = "chrome"`）；Selenium Manager 自动拉驱动
5. Live 栈登录二选一：
   - `ACCEPT_EMAIL` + `ACCEPT_PASSWORD`（走 Keycloak iframe）
   - `ACCEPT_COOKIE`（`INNOSCALE_session=...; INNOSCALE_session_sig=...`，DevTools → Network 复制，**勿提交**）

## 运行

### Mock 模式完整回归（U1–U58 Mock 可自动化全集，共 57 条，免 Keycloak / 真实沙箱）

```powershell
# 终端 1：启动 Vite Mock 服务
$env:VITE_API_MOCK = "1"; npm --prefix apps/web run dev -- --host 127.0.0.1 --port 5173

# 终端 2：运行 Selenium U1-U58 完整回归套件（13 个文件 / 57 条）
cd accept/dialogue-lifecycle-selenium
$env:ACCEPT_MOCK_MODE = "1"
$env:ACCEPT_BASE_URL = "http://127.0.0.1:5173"
$env:ACCEPT_BROWSER = "chrome"
$env:ACCEPT_HEADLESS = "1"
.\.venv\Scripts\python.exe -m pytest tests/test_01_happy_path.py tests/test_02_recycle_resume.py tests/test_03_quota.py tests/test_05_browser_switch.py tests/test_06_delete_session.py tests/test_08_echo_and_history.py tests/test_09_parallel_sessions.py tests/test_10_stop_and_steer.py tests/test_11_extended_lifecycle.py tests/test_12_lifecycle_edges.py tests/test_13_remaining_scenarios.py tests/test_14_decisions.py tests/test_15_platform_and_isolation.py --html=reports/report.html --self-contained-html -v
```

常用 pytest markers：`happy`、`recycle`、`quota`、`billing`、`browser_switch`、`delete`、`drift`、`echo`、`history`、`parallel`、`stop`、`steer`、`extended`、`edge`、`remaining`、`decisions`、`platform_isolation`、`perf`、`gates`。

Mock 控制面动作（`POST /api/mock/control`）：`reset`、`set_busy`、`force_cold`、`seed_cos`、`set_live_window`、`set_scenario`、`set_user`（换账号）、`set_history_down`（COS 503）、`expire_session`（登录过期）、`seed_sessions`（批量会话）、`suspend_session`（在线停用）、`exhaust_billing`（额度耗尽）、`set_skills`（动态技能）、`set_checkpoint_fail`（删除 409）、`rotate_credentials`（凭据替换）、`set_degraded`（降级恢复提示条）、`kill_sandbox`（容器/AGS 漂移死亡）、`set_platform_refusal`（平台容量/熔断/禁用/超时）、`rotate_relay_key`（中继密钥轮换）。提问含 `VERY_SLOW` 时 Mock 回答约持续 20 秒。

### Live Daily 栈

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
| `ACCEPT_BASE_URL` | `http://127.0.0.1:3000` | 本地 gateway（Mock 模式设 `http://127.0.0.1:5173`） |
| `ACCEPT_MOCK_MODE` | `0` | 设 `1` 走 Vite 全栈 Mock 控制面与状态重置，跳过 Keycloak |
| `ACCEPT_EMAIL` / `ACCEPT_PASSWORD` | 空 | UI 登录 |
| `ACCEPT_COOKIE` | 空 | 注入会话 cookie |
| `ACCEPT_HEADLESS` | `1` | 无头 |
| `ACCEPT_BROWSER` | `edge`（Win）/ `chrome`（sh） | 浏览器 |
| `ACCEPT_COLD_READY_TIMEOUT_S` | `90` | cold continue → ready |
| `ACCEPT_SKIP_PROMPT` | 未设 | `1` 跳过 Gateway 发 prompt |
| `SANDBOX_CHECKPOINTS` | `off` | 非 `off` 时 release 带 `force:true` |
| `ACCEPT_ENABLE_BILLING` | 未设 | `1` 才跑 live 欠费用例 |
| `ACCEPT_ENABLE_DRIFT` | 未设 | `1` 才跑 live 杀容器漂移用例 |
| `WORKSPACE_ID` | 空 | 固定工作区；空则用登录后 URL |

## 与现有脚本的关系

- `scripts/accept-opencode-i5.mjs` / `accept-opencode-perf.mjs`：纯 HTTP，仍可单独用。
- 本目录补的是**交互侧**出门条：rail、cold 只读回显、continue 按钮、配额/计费卡片、删除确认、以及 `<OpencodeChat>` 回显/并行/停止/steer/产物预览。
- 功能基线单测仍按主文档：`npm --prefix apps/api test`、`npm --prefix apps/web test`。
