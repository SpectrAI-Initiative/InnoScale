# AGS 冷启动实测（2026-12-03，上海）

> 目的：回答“腾讯云 sandbox 冷启动一个要多久 / 多测几轮取均值 / 预留策略”，并顺带确认真实 AGS 接口与 Broker 代码的差异。
>
> 结论先行：**真实 OpenCode v2.4.3 镜像冷启动约 5.0s；AGS envd exec、真实 COS checkpoint、快照 restore、L0 COS 挂载 restore 和 Broker 的 ensure→release→ensure 端到端都已打通；P1/P2/P3/P4/P5/P6/P8 全部通过。**

## 1. 环境与方法

| 项 | 值 |
|---|---|
| 日期 | 2026-12-03 17:28–17:40（Asia/Shanghai） |
| 地域 | `ap-shanghai` |
| API | `ags.tencentcloudapi.com`，Version `2025-09-20` |
| 规格 | 4 vCPU / 8GiB / 10GiB 系统盘 |
| 网络 | `PUBLIC` |
| 鉴权 | `AuthMode=TOKEN`；所有端口用 `Token`（`TrafficToken` 在 VPC 模式工具的 runtime 端口回 401，见 2026-12-10 更正） |
| 测量口径 | 发 `StartSandboxInstance` → 实例 `RUNNING` → 健康检查 <400；每轮结束 `StopSandboxInstance` 并确认停止，再下一轮 |

测量脚本：`scripts/ags-cold-start.mjs`（无第三方依赖，`--dry-run` 可先看请求）。原始样本在各 `ags-cold-start-*` / `ags-concurrency-*` 目录的 `samples.jsonl`。

## 2. 结果

### 2.1 冷启动（10 轮）

| 组 | 工具 / 镜像 | 总耗时 mean | P50 | P95 | P99 | min–max |
|---|---|---|---|---|---|---|
| T0 官方 code-interpreter（2C1G，平台快照） | `sdt-kuqy6gci` | **642ms** | 587ms | 850ms | 850ms | 548–850ms |
| T1 自定义镜像，无挂载（4C8G） | `sdt-rcigcdd8` / `ags-image/sandbox-code:latest` | **3030ms** | 2950ms | 3272ms | 3272ms | 2862–3272ms |
| T2 自定义镜像 + COS 挂载（4C8G） | `sdt-8w9v4lvw` / 同镜像 | **3248ms** | 3195ms | 3867ms | 3867ms | 3000–3867ms |
| T3 另一个自定义镜像（envd） | `sdt-rb003tla` / `ags-image/envd:v0.5.14` | 3293ms（1 轮） | — | — | — | — |
| T4 **真实 OpenCode v2.4.3**，无挂载（4C8G） | `sdt-5qmu5jya` / `innoscale-opencode-runtime:v2.4.3` | **4998ms** | 4876ms | 5843ms | 5843ms | 4707–5843ms |

**T4 说明**：这是 uanu2002 的正式 pin 镜像，仓库地址 `ccr.ccs.tencentyun.com/innoscale/innoscale-opencode-runtime:v2.4.3`，manifest digest `sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec`（与交付清单一致）。按 `delivery.md §4.2` 建 tool：`Command=/usr/bin/tini`、`Args=["--","/usr/local/bin/innoscale-opencode-entrypoint"]`、Ports 4096 + 49983、Probe 走 49983 `/health`、`INNOSCALE_ENVD=on`；`SecurityContext.Privileged=false` 也能正常起。建 tool 本身约 2 分钟（平台拉 202MiB 镜像），之后 10 轮稳定在 4.7–5.8s。因为没有挂 `/workspace`、`/data/opencode`，这组是“纯镜像 + runtime 启动”的下限，生产挂载后再测会略高。

**拆分（T1/T2）**：`StartSandboxInstance` 返回到 `RUNNING` 约 2.6–2.8s，已占大头；健康检查只多约 0.2–0.4s。也就是说，时间主要花在云侧调度/启动，不是 OpenCode 健康检查。

### 2.2 并发（6 / 12 台同时起）

| 样本 | 总耗时 |
|---|---|
| 6 台同时 `Start`（自定义 4C8G，无挂载） | mean 3141ms，P50 3125ms，P95 3298ms，min 3014ms，max 3298ms |
| 12 台同时 `Start`（打满默认 CPU/内存配额：48C/96GiB） | mean 3167ms，P50 3165ms，P95 3291ms，min 3031ms，max 3291ms |

没有出现排队、限流或 `RequestInProgress`；12 台打满配额时，启动时延与单台基本同一水平。6 台时 `ClientToken` 冲突过一次，原因是脚本按秒生成 runId，多个进程撞了同一个 token；改成随机后缀后 6/12 台均通过。生产 Broker 用 `sandboxId` 做 ClientToken，不会撞。

### 2.3 暂停 / 恢复（5 轮）

| 阶段 | mean | P50 | P95 |
|---|---|---|---|
| 冷启动到健康 | 2965ms | 2929ms | 3216ms |
| pause（到 `PAUSED`） | 1421ms | 1412ms | 1549ms |
| resume（到 `RUNNING`） | 2753ms | 2667ms | 3156ms |
| resume 到健康 | **3027ms** | 2925ms | 3417ms |

**恢复并不比冷启动快**（3.03s vs 2.97s）。暂停池对时延没有收益，只能省计算费。

### 2.5 AGS envd exec / checkpoint（真实镜像，1 轮）

在真实 OpenCode 实例上经 envd 49983 执行命令：

```text
uid=1000(opencode) gid=1000(opencode) groups=1000(opencode)
/workspace
/data/opencode/data/opencode/opencode.db 存在
```

`RuntimeCheckpoints` 走同一个 `exec` 做 checkpoint（内存 BlobStore）：

| 产物 | 大小 |
|---|---|
| `state.tar.gz` | 12,704 bytes |
| `manifest.json` | 489 bytes |
| `latest.json` | 84 bytes |

结论：**AGS 上 checkpoint 导出已经打通**，包括列工作区、锁文件 sha256、`/data/opencode` 打包、manifest 和 latest 写入；`supportsRestore=true`，checkpoint 已可在 AGS 启用。restore 用 checkpoint 时写入 AGS 快照，启动时从快照恢复，见 §2.7。

### 2.6 模板快照（1 轮）

| 项 | 值 |
|---|---|
| `CreateSandboxSnapshot` 到 `ACTIVE` | 159ms |
| 从快照 `StartSandboxInstance` 到健康 | **2995ms** |

对这个自定义工具，快照启动与普通冷启动基本一样（3.0s），没有复现官方“毫秒级”宣传。官方 code-interpreter 的 0.64s 更可能来自平台预置快照 + 2C1G 小规格，而不是通用自定义镜像路径。

### 2.7 AGS 快照恢复真实数据（1 轮）

| 步骤 | 结果 |
|---|---|
| 源实例 | `in3f...`，以 uid 1000 写入 `/data/opencode/restore-marker`（`hello-from-source`） |
| `CreateSandboxSnapshot` | `snapshot-01a24181-...`，`ACTIVE` |
| 停源实例，`StartSandboxInstance` 带 `SnapshotId` | `75hsd...` 到 `RUNNING` |
| 恢复后 exec | `cat /data/opencode/restore-marker` → `hello-from-source` |

补充：把 `RuntimeCheckpoints.checkpoint` 的 `providerState` 写进 manifest 后，用 `provider.create({ restoreState })` 从快照启动，已验证 `/data/opencode` 的 marker 还在，且新传入的 `INNOSCALE_RELAY_API_KEY` 出现在运行时配置里（说明 per-session 凭证能刷新）。注意：从快照启动不能带 `ToolName`；如果工具配了 L0 存储挂载，restore 时要通过 `AgsProviderConfig.workspaceStorage/dataStorage` 重新声明并挂载，否则工作区不会挂回。

### 2.8 Broker 端到端：ensure → release → ensure（1 轮）

| 步骤 | 结果 |
|---|---|
| `ensure` | `sbx_80bd...`，`runtimeStatus: fresh` |
| `exec` 写 `/data/opencode/broker-marker` | 成功 |
| `release` | `cp_20261204145424_fff2616d`，状态 `terminated`，事件 `checkpoint_ok` → `released` |
| 再次 `ensure` 同一会话 | `sbx_a71d...`，`runtimeStatus: restored` |
| 恢复后 `exec` | marker 还在，且新的 `second-token` 出现在运行时配置 |

结论：**沙箱层的 ensure → checkpoint → release → restore 已在 AGS 真实镜像上闭环。**

### 2.9 真实 COS checkpoint（1 轮）

| 项 | 结果 |
|---|---|
| COS 桶 | `innoscale-agent-history-daily-1301089369`，前缀 `sandbox-coldstart` |
| `checkpoint` | `cp_20261204145522_d9254443` |
| 回读 | `stateBytes 430080`，manifest/tar/latest 都能读回 |
| providerState | `{"kind":"ags-snapshot","snapshotId":"snapshot-01a2418d-..."}` |

结论：**L2 已用真实 COS 桶跑通**，不是只测了签名或内存存储。测试对象在 `sandbox-coldstart/u1/w1/...`，不写 agent history 前缀。

### 2.10 带 L0 COS 挂载的 restore（1 轮）

| 项 | 结果 |
|---|---|
| tool | `innoscale-opencode-v243-l0`，COS 挂载 `/workspace` |
| ensure → exec | `/workspace` 可写（`l0-ok`），Broker `writeFile`/`readFile` 正常 |
| release → ensure | `runtimeStatus: restored`，`/workspace` 文件还在 |

结论：L0 COS 挂载 + restore 可用。**前提是 AGS 拉镜像/挂载用的 CAM 角色要有 COS 写权限**；只给 `QcloudCOSReadOnlyAccess` 时 `/workspace` 写入会报 `Input/output error`，这是实测踩到的坑。

### 2.11 性能门禁（AGS 真实镜像 + L0）

| 门禁 | 实测 | 要求 |
|---|---|---|
| P1 热绑定 → 首条命令 | **464ms** | ≤2s |
| P2 冷启动可 exec | **5461ms** | ≤15s |
| P3 已绑定 exec 往返 | mean **58ms**，P95 **63ms** | ≤500ms |
| P4 回收完成并可再 ensure | release **1725ms** | ≤30s |
| P5 含 restore 的冷 ensure | **5917ms**，`restored` | ≤20s |
| P6 第 3 会话拒绝 | **1ms**，429 `sandbox_quota_exceeded` | 快速返回 |
| P8 回收后无租约泄漏 | 活跃实例 **0** | 归零 |

全部通过。

## 3. 结论

1. **时延结论：自定义占位镜像约 3.0s；真实 OpenCode v2.4.3 约 5.0s、P95 5.8s，仍满足 P2 ≤15s。**
2. **COS 挂载的额外开销很小**：均值 +0.2s，P95 +0.6s。生产形态可以放心用 COS/CFS 挂载。
3. **并发 6/12 台都没有排队**；当前默认配额 12 台（4C×12）主要限制容量，不是启动速度。
4. **暂停池不适合做“时延预留”**：resume 3.0s，和冷启动一样；只适合省计算费（0.021 元/小时/台 vs 1.89 元/小时/台）。
5. **真实镜像的 T4 已跑通**：镜像拉取发生在建 sandbox tool 阶段（约 2 分钟），不计入实例冷启动；T4 的 5.0s 是镜像已缓存后的启动时延。首次上线前要先把 tool 建好并预热，别把 2 分钟算进用户等待。
6. **官方 2C1G 工具 0.64s** 说明平台本身可以很快；自定义 4C8G 的 ~2.5s 调度开销是当前基线，不是镜像问题。
7. **Broker 管理 API 已补齐**：`exec` / `readFile` / `writeFile` / `listDirectory` / `grep` 都走 provider，Docker 和 AGS 共用；Broker 测试 **96 passed / 13 skipped**。

8. **P1/P2/P3/P4/P5/P6/P8 全部通过**：热绑定首命令 464ms、冷启动 5.46s、exec 往返 P95 63ms、release 1.7s、restore 5.9s、第 3 会话 1ms 拒绝、回收后活跃实例 0。

9. **AGS 侧 checkpoint + restore + Broker 端到端已打通**：checkpoint 写真实 COS 的 manifest/tar + AGS 快照 id；restore 从快照启动并刷新每会话 env；`ensure → release → ensure` 返回 `restored`。快照是平台特有资源，需要做保留/清理；带 L0 存储挂载时要在 provider config 里声明 storage。

## 4. 预留策略建议

| 场景 | 建议 |
|---|---|
| 默认 | **不预留**。按需 `ensure`，真实镜像 P95 5.8s，用户可接受；省掉常驻成本 |
| 首次上线 / 新镜像 | **做镜像预热**（`CreatePreCacheImageTask`），再跑 10 轮复测；预热存储费约 0.00025 元/GiB/小时，可忽略 |
| 需要更低的“点开到首条命令” | 先优化前端/网关，不要先加运行池；3s 里 2.6s 是云侧调度，运行池只能省这部分 |
| 确实要压到 1s 内 | 运行池 K 台（1.89 元/小时/台），K 按峰值并发 − 可接受等待估算；不要用暂停池，resume 不更快 |
| 容量 | 默认 12 台，按 `2N` 估峰值并提前提配额；daily/prod 分池；**配额不是预留**，不能对外承诺 |
| 预算 | 本次实测总费用 < 1 元（按 4C8G 0.000524 元/秒估算） |

## 5. 实测发现的 Broker 代码问题（必须先修）

真实起实例暴露了 `jiabei/sandbox-broker` 里 AGS provider 的 4 个问题；此前只验证了签名和只读接口，所以没发现。**这 4 个已在分支工作区修复，并用真实 OpenCode 镜像起实例验证。**

1. **`Metadata` 字段名错了**：代码用 `{ Key, Value }`，AGS 要 `{ Name, Value }`。`StartSandboxInstance` 直接报 `UnknownParameter: Metadata.0.Key`；`list()` 里 `m.Key` 也永远匹配不到，对账会认为没有自己的实例。
2. **`buildAgsToolSpec()` 的 Probe 不合法**：`ReadyTimeoutMs` 最大 30000（代码写 60000）；缺 `ProbeTimeoutMs`（最小 100）和 `SuccessThreshold`（必须为 1），创建工具会被拒。
3. **自定义工具缺必填项**：`Command` 必填；从 CCR/TCR 拉镜像必须带 `RoleArn`；当前 spec 两者都没有。
4. **Token 选错**：envd 49983 必须用 `Token`。2026-12-10 更正：VPC 模式工具的 runtime 端口（4096）也只认 `Token`，`TrafficToken` 回 401 `AUTHENTICATION_FAILED`；本文的公网模式测量里 `TrafficToken` 能用。代码现在所有端口都用 `Token`。

这四条已在本轮用真实 API 验证并修复；AGS 真实 OpenCode 镜像已能起实例，envd exec、checkpoint 导出和快照 restore 也已打通。剩余是快照保留策略和带 L0 storage 的 restore 验证。

## 6. 复现

```bash
# 只读检查
node scripts/ags-cold-start.mjs --quota --tools --instances

# 看请求，不花钱
node scripts/ags-cold-start.mjs --dry-run --tool-type custom \
  --image ccr.ccs.tencentyun.com/ags-image/sandbox-code:latest \
  --port 49983 --health-path /health

# 10 轮（需要凭证；默认读桌面 SecretKey.csv）
node scripts/ags-cold-start.mjs --run --rounds 10 --tool-type custom \
  --tool-name innoscale-coldstart-custom --image ccr.ccs.tencentyun.com/ags-image/sandbox-code:latest \
  --port 49983 --health-path /health

# 暂停/恢复
node scripts/ags-cold-start.mjs --pause-resume --rounds 5 --tool-name innoscale-coldstart-custom \
  --port 49983 --health-path /health

# 清理测试实例
node scripts/ags-cold-start.mjs --cleanup
```

## 7. 证据

- 原始样本：`docs/ags-cold-start-2026-12-evidence/ags-cold-start-20261203-093525`（T0）、`.../ags-cold-start-20261203-093222`（T1）、`.../ags-cold-start-20261203-093419`（T2）、`.../ags-cold-start-20261203-093620`（pause/resume）、`.../ags-concurrency-b-1..6`（6 并发）、`.../ags-concurrency-12-1..12`（12 并发）、`.../ags-snapshot-test-2`（快照）、`.../ags-cold-start-20261204-141920`（T4 真实镜像）、`.../ags-envd-exec.txt`（envd exec）、`.../ags-checkpoint.txt`（AGS checkpoint）、`.../ags-snapshot-restore.txt`、`.../ags-l2-restore.txt`（完整 L2 restore）、`.../ags-broker-e2e.txt`（Broker 端到端）、`.../ags-cos-checkpoint.txt`（真实 COS）、`.../ags-l0-restore.txt`（L0 挂载 restore）、`.../ags-perf.txt`（性能门禁）。
- 工具 ID：`sdt-kuqy6gci`（官方）、`sdt-rcigcdd8`（自定义）、`sdt-8w9v4lvw`（COS 挂载）、`sdt-rb003tla`（envd）、`sdt-5qmu5jya`（真实 OpenCode）；T0–T4 已全部删除；测试 CAM 角色也已删除。
- 镜像 digest：`sha256:21b067114e8615b607b7b377e7a2e5ef8e6160c6525059f1d9628a9ec637003a`（sandbox-code）；`sha256:339efc1a2186ae32b9cbe388c0069c33f9c844361d7dcbc830f4e9863d6e8e51`（envd）；`sha256:9c4b79b89a8a0a21d4c8de40e8b11bbbc177df2eef108d2340738dcae19f8aec`（真实 OpenCode v2.4.3）。
- 真实镜像的 SQLite：`/data/opencode/data/opencode/opencode.db`；checkpoint 范围是 `/data/opencode` 整个目录。
- COS 测试前缀：`innoscale-agent-history-daily-1301089369/sandbox-coldstart/`（只放了 0 字节 `.keep` 占位对象，挂载为只读；占位对象保留，便于下次复测直接建 COS 挂载工具）。
