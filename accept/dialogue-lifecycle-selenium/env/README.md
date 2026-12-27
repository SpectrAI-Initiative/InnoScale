# 专用环境：欠费 + 漂移

用于[对话验收 U9 和 U10](../../../docs/acceptance/对话生命周期验收.md)。仅限隔离的本地测试栈和专用 Daily 测试账号。不要指向预发或生产，操作前记录原始状态，结束后复核恢复结果。

## 欠费（402 `billing_rejected`）

本地 `BILLING_ENFORCEMENT_ENABLED=true`，且用户本月已领过 `period_free_grant` 时：把 `billing_accounts.balance_credits` 临时改成 `0`，`continue` 会在 ensure 前被拦住（ensure 次数 = 0）。测完务必 `--restore`。

```powershell
# 查当前余额
.\env\setup-billing-zero.ps1 -UserId <userId> -Action show

# 清零 → 跑欠费用例 → 恢复
.\env\setup-billing-zero.ps1 -UserId <userId> -Action zero
# … 跑验收 …
.\env\setup-billing-zero.ps1 -UserId <userId> -Action restore -RestoreBalance <原余额>
```

不要对生产账号长期留 0；脚本只改计费库余额行，不关首赠开关、不重建容器。

## 漂移（杀沙箱后再 continue）

本地已是 `SANDBOX_PROVIDER=docker` + `SANDBOX_DOCKER_ALLOWED=true`。活沙箱带标签 `innoscale.sandbox=1`：

```powershell
docker ps --filter "label=innoscale.sandbox=1"
docker rm -f <containerId>   # 验收脚本会自己杀
```

设 `ACCEPT_ENABLE_DRIFT=1` 后跑 `tests/test_07_drift.py`，或用浏览器同源脚本（见 `run_optional_scenarios.mjs`）。
