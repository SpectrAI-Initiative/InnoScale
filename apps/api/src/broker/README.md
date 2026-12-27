# Sandbox Broker（沙箱分配）

[系统架构](../../../../docs/architecture/架构.md#5-sandbox-broker) · [主机状态](../../../../docs/architecture/主机交互架构.md) · [密钥隔离](../../../../docs/architecture/沙箱密钥隔离.md)

Broker 按产品会话分配、复用和回收实例。计费检查在申请前完成，HTTP 与 SSE 由 Gateway 转发，消息同步由控制面钩子完成。

## 控制面怎么用

生产装配见 [deps.ts](../deps.ts)。以下示意一次调用的顺序，`broker` 和已授权的请求参数由控制面提供。

```ts
// Billing 资格通过之后才调用
const sandbox = await broker.ensure({
  userId, workspaceId, sessionId,       // sessionId = 产品会话 id
  workspacePath: workspace.folderPath,  // L0，provider 自己映射挂载源
  runtimeEnv: { INNOSCALE_RELAY_BASE_URL: relayUrl }, // 不含密钥；中继令牌和口令由 deps.credentials 按沙箱签发
});
// sandbox.endpoint → Gateway 代理目标；sandbox.runtimePin → 会话映射表

await broker.markBusy(sessionId);  // 一轮开始（busy 不会被空闲回收，也不会被配额让位暂停）
await broker.settleTurn(sessionId); // 一轮结束：运行时确认没有新一轮在跑才回到空闲
// 仅需无条件标记空闲时才使用 markIdle，正常回合走 settleTurn。
await broker.touch(sessionId);     // 有流量时顺延空闲期限
await broker.release({ sessionId, reason: "user", userId });

// 后台维护：控制面启动时调一次，关闭时 stop()
const maintenance = startBrokerMaintenance(broker); // 每 60s 一轮，每 5 轮对账一次
// 一轮 = 周期 checkpoint → 空闲回收（checkpoint → pause 或销毁）→ 清理孤儿实例
// 多个 app 实例都可以启动它：MySQL 锁保证同一时刻只有一个实例在跑
```

`ensure` 的语义：

| 情况 | 结果 |
|---|---|
| 该会话已有运行中的沙箱 | 复用（`reused: true`）；实例已死则自动换一台，不返回失效地址 |
| 该会话的沙箱已暂停 | 恢复同一台（`runtimeStatus: "resumed"`），需要占一个名额 |
| 新会话，用户已有 2 台活跃且其中有空闲（`bound`） | 自动 pause/release 最久未用的空闲台，给新会话让出名额 |
| 新会话，用户已有 2 台且都在忙（`busy`/`creating`） | `SandboxQuotaExceededError`（429），带 `activeSessionIds` |
| 平台总数到上限 | `SandboxCapacityError`（503） |
| 近期创建失败率 > 5% | `SandboxCircuitOpenError`（503，带 `retryAfterSec`） |
| 会话属于另一个用户 | `SandboxOwnershipError`（403） |
| 有 checkpoint 且恢复失败 | 仍返回可用沙箱，`runtimeStatus: "degraded"`，不报 500 |

所有错误都继承 `SandboxError`，带 `httpStatus` 和 `code`，路由层直接映射。

## 沙箱内工具 API

控制面的 Agent 工具层直接调 Broker，不需要知道 Docker/AGS：

```ts
await broker.exec(sessionId, ["sh", "-c", "ls"], { timeoutMs: 30_000 });
await broker.readFile(sessionId, "/workspace/a.txt");        // Buffer
await broker.writeFile(sessionId, "/workspace/a.txt", "hi"); // 单次 ≤512 KiB
await broker.listDirectory(sessionId, "/workspace");         // { name, path, type, size }[]
await broker.grep(sessionId, "TODO", "/workspace");          // "path:line:text"
```

- 要求会话有 `bound` / `busy` 沙箱；`paused`、`creating`、已回收返回 409/404。
- 路径必须是绝对路径，拒绝 `..`；目录不存在返回 404。
- `readFile` 用 base64 传输，`writeFile` 单次上限 512 KiB（受 envd/ARG_MAX 限制）。
- AGS 走 envd Connect RPC（49983）；Docker 走 `docker exec`。
- `grep` 退出码 1（无匹配）视为成功；输出默认截到 1 MiB。

同一会话在多个 app 实例上同时 ensure，只会建一台；同一用户的配额用 MySQL `GET_LOCK` 按用户串行判断，多实例下也成立（见 `mysql-store.integration.test.ts`）。

## 状态

活跃名额由 `creating`、`bound`、`busy` 占用。休眠中、释放中和已暂停实例不占名额，详见[状态映射](host-state.ts)。

## 回收与 checkpoint（L2）

`release` / `pause` 前先做 checkpoint。checkpoint 失败时**保留实例**并抛 `SandboxCheckpointError`（409），除非 `force: true`（管理员强制回收）。没有配置 checkpoint 时记 `checkpoint_skipped` 事件后照常回收。

实现在 `checkpoint/runtime-checkpoints.ts`，存到本环境的 COS 桶（复用 `COS_*` 配置，daily / prod 各写各的）：

```
{COS_KEY_PREFIX}/{userId}/{workspaceId}/runtime/{sessionId}/checkpoints/{id}/manifest.json
{COS_KEY_PREFIX}/{userId}/{workspaceId}/runtime/{sessionId}/checkpoints/{id}/state.tar.gz
{COS_KEY_PREFIX}/{userId}/{workspaceId}/runtime/{sessionId}/latest.json   ← 最后写，半成品不会被读到
```

### 忙碌与配额让位

- Gateway 在运行时接受提问后调用 `markBusy`。回合结束调用 `settleTurn`，通过 `isTurnRunning` 查询 `GET /api/session/active`。没有新回合时才恢复 `bound`，恢复后再次核对。让位前也会复查状态，避免抢占正在执行的任务。
- 运行时查询超时不代表实例消失。维护任务向 provider 确认实例已不存在后才标为 `failed`。`settleStaleBusy` 可以清理控制面重启后残留的忙碌状态。
- 维护任务按运行时是否仍在执行、是否应答和 TTL 决定回收时机。查看[具体回收条件](broker.ts)和[维护周期](maintenance.ts)。由 `/api/session/:id/command` 触发的任务也会标记忙碌，回合结束后由维护任务复查。

### 保存和恢复

`manifest.json` 记录会话/用户/工作区/来源实例/pin、`cwd`、`envAllowlist`（只记变量名）、工作区文件清单（路径/大小/mtime，最多 5000 个，跳过 `.git`、`node_modules`、`.venv` 等）、依赖清单（锁文件 sha256 + `pip freeze`）、`openTasks`、`memoryStoreEtag`、运行时状态路径与大小、原因、时间。`state.tar.gz` 是 `SANDBOX_RUNTIME_STATE_PATHS` 指定目录（OpenCode 的 SQLite 所在目录）的打包。全量 stdout、平台密钥不进 checkpoint。

恢复：`ensure` 新建沙箱时先取最新 checkpoint，**在 runtime 启动前**把状态文件放回（docker：`create` → `cp` → `start`），就绪后核对工作区文件和状态文件还在不在。缺了东西或读不到 checkpoint → 仍返回可用沙箱，`runtimeStatus: "degraded"`，原因在 `restoreNotes`，并写进该沙箱记录的 `statusDetail`（`restore_degraded: …`）。`SandboxBroker.restoreNotice(sessionId)` 把这段原因交给运行时路由，由前端在对话上方提示用户；沙箱被释放后提示随之消失。

AGS 快照句柄（`manifest.json` 的 `providerState`）：从快照启动实例后该快照即被删除，所以 `ensure` 恢复成功后会调用 `CheckpointHooks.consume` 把这份 checkpoint 的句柄清空。新快照因配额未能创建时，checkpoint 沿用上一个句柄，但会先经 `provider.stateAvailable` 确认它还在，已不存在的不写入。

装在沙箱系统盘里、工作区外面的依赖（`pip install` 到镜像里的包）**不会自动重装**：清单里有记录，由 Agent 按需重装。

控制面可以传 `describeSession(record)`，提供 `openTasks`、`memoryStoreEtag`（L3 版本）、`cwd`，会写进 manifest。

`onBeforeRelease` 在 checkpoint 成功之后、实例消失之前调用（`release` 和 `pause` 都会走）。控制面用它把 OpenCode 对话快照写入 COS（L1）。`onIdle` 在回合变为 idle 且沙箱还在时再同步一次。两者失败都只记日志，不阻止回收。

## 数据

- `sandbox_instances`：每台沙箱一行，含规格、pin、endpoint、状态、最近活跃时间。
- `sandbox_events`：审计；`released` / `paused` / `marked_failed` 事件带 `core_seconds`（核数 × 运行秒数），`metering()` 按用户汇总核时。

两张表都不加外键：审计和核时记录要比用户、工作区、会话活得久。

## Provider

| `SANDBOX_PROVIDER` | 状态 | 用途 |
|---|---|---|
| `docker` | 已实现 | 本地 / 开发联调；每台沙箱一个容器。必须同时设 `SANDBOX_DOCKER_ALLOWED=true`，**线上禁止** |
| `ags` | 已实现，预发与生产在用 | 腾讯云 Agent 沙箱，线上默认方案（见下节） |

测试和控制面 mock 可用 `FakeSandboxProvider` + `MemorySandboxStore`。

真 Docker 端到端测试（默认跳过；需要本机 Docker、当前用户在 `docker` 组、`TEST_DATABASE_URL` 指向测试库）：

```bash
SANDBOX_DOCKER_E2E=1 TEST_DATABASE_URL=mysql://user:pw@127.0.0.1:3306/innoscale_test \
  npm --prefix apps/api test -- src/broker/providers/docker.e2e.test.ts
```

用 `busybox` 的 HTTP 服务顶替 OpenCode 镜像，验证：4C/8GiB 限制与 init 进程、只挂本会话工作区、复用、配额拒绝、实例被杀后自动替换、暂停让出名额再恢复同一台、清理孤儿容器、全部释放后不留容器。运行前要求本机没有其他 `innoscale.sandbox` 容器。

Docker provider 的容器：`--cpus 4 --memory 8192m --init`，标签 `innoscale.sandbox.*`，丢弃全部 capability 后只加回文件属主/切换用户所需的几项，`no-new-privileges`，工作区 bind 到 `/workspace`。磁盘 10 GiB 限制需要 overlay2 + xfs pquota，用 `SANDBOX_DOCKER_DISK_QUOTA=true` 开启。

## AGS provider

[AGS provider](providers/ags.ts)通过腾讯云 API 创建和管理实例。`SANDBOX_MODE=remote` 时必须提供 `SANDBOX_RUNTIME_IMAGE`，AGS 实际使用的镜像由本环境工具模板决定。发布时让 CI 对齐已有工具，见[运行时镜像](../../../../docs/architecture/OpenCode运行时镜像.md)。

- 每个环境一个**沙箱工具**（模板），由运维一次性创建，内容用 `buildAgsToolSpec()` 生成：runtime 镜像、4C/8Gi/10Gi、端口与健康检查、网络、名为 `workspace` 的存储挂载（COS 或 CFS），不开特权。
- 每台沙箱是从该工具启动的一个实例，`ClientToken = sandboxId` 防止重试多起实例，`MountOptions.SubPath` 把工作区缩到本会话目录（`SANDBOX_AGS_PATH_MAP`）。
- 新建与快照恢复使用 `innoscale-sandbox-v2`、`innoscale-control-plane` 和 `innoscale-created-ms`。旧版本会误回收带 `innoscale-sandbox-id` 的其他环境实例，升级时禁止双写旧标记。对账只回收明确属于本控制面、超过保护期且复核后仍无活动绑定的实例。旧标记仅用于识别既有绑定的存活状态。升级前应待旧会话释放，回退旧版本前也应先排空新实例。
- AGS 工作区 CSV 上传需要该挂载桶的 `cos:GetBucketVersioning` 和上传前缀的 `cos:PutObject`。只允许从未启用过版本控制的桶，无法确认时返回 503。同名冲突返回 409。
- 访问地址 `https://{port}-{instanceId}.{region}.tencentags.com`，请求头 `X-Access-Token`。`ensure` 的结果里有 `endpointHeaders`，**Gateway 每个请求都要带上**；过期（401/403）时调 `broker.endpointHeaders(sessionId)` 换新的。
- 暂停用只保留磁盘的暂停（`Memory: false`）。

### AGS 故障定位

| 现象 | 检查 |
|---|---|
| 容量不足 | 核对区域实例数、CPU、内存、暂停实例数和工具限额，再对照平台上限 |
| VPC 工具创建失败 | 核对服务相关角色 `AGS_QCSLinkedRoleInSandboxTool`、网络、CAM `RoleArn` 和 TCR 拉取权限 |
| 实例启动超时 | 检查入口、`INNOSCALE_ENVD=on`、envd 的 49983 探针和就绪窗口。配置见 `buildAgsToolSpec()` |
| 实例鉴权失败 | 核对 VPC 运行时和 envd 使用的 `Token`，不要把 `TrafficToken` 当作通用访问凭据 |
| 数据库 `chmod` 报 `EPERM` | `/data/opencode` 不能挂 COS。工作区挂载与运行时状态盘分开配置 |
| 对账匹配不到实例 | 元数据键使用 `Name`，复核控制面归属、保护期和该实例的活动绑定 |

## 网络隔离（docker provider）

以下描述启用专用隔离网络时的约束。本地启动脚本默认设置 `SANDBOX_DOCKER_ISOLATION=off`，不提供这些网络隔离保证。

启用隔离后，沙箱只能访问允许的公网和控制面端口，不能访问云元数据服务（169.254.x）、内网（10/8、172.16/12、192.168/16、100.64/10）、宿主机本身和其他沙箱。

做法分两层：

1. **专用 Docker 网络**：关闭同网容器互访（`enable_icc=false`）；沙箱 IP 只从 `10.250.0.128/25` 分配，控制面容器用池外的固定 IP `10.250.0.2`。沙箱去掉了全部 capability，改不了自己的 IP，冒充不了控制面。
2. **宿主机防火墙**：`host/sandbox-network.sh` 在 `DOCKER-USER` 和 `INPUT` 链上加规则。需要 root，**开机后和 Docker 重启后都要再跑一次**（iptables 规则不随重启保留）。

```bash
sudo apps/api/src/broker/host/sandbox-network.sh           # 建网络 + 装规则（可重复执行）
sudo apps/api/src/broker/host/sandbox-network.sh --check   # 规则在不在
sudo apps/api/src/broker/host/sandbox-network.sh --verify  # 起临时沙箱实际探测一遍
sudo apps/api/src/broker/host/sandbox-network.sh --down    # 拆掉
```

脚本参数：`SANDBOX_DOCKER_SUBNET`（默认 `10.250.0.0/24`，不能和 VPC 重叠）、`SANDBOX_DOCKER_IP_RANGE`、`SANDBOX_DOCKER_CONTROL_IP`、`SANDBOX_DOCKER_CONTROL_PORTS`（沙箱可访问的控制面端口，默认 `8787`）、`SANDBOX_DOCKER_HOST_PORTS`（沙箱可访问的宿主机端口，默认无，仅开发用）、`SANDBOX_EGRESS=internet|none`。

Broker 默认 `SANDBOX_DOCKER_ISOLATION=required`：网络不是这个脚本建的就拒绝起沙箱。没有 root 的笔记本和测试可设 `off`，此时只自动建一个关闭互访的网络，**不挡内网和元数据**，线上不能用。

控制面跑在容器里时，Compose 要让它以 `10.250.0.2` 加入这个外部网络：

```yaml
services:
  api:
    networks:
      default: {}
      innoscale-sandbox:
        ipv4_address: 10.250.0.2
networks:
  innoscale-sandbox:
    external: true
```

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SANDBOX_MODE` | `off` | `off` \| `remote`。`local_exec` 被拒绝（工具不能跑在应用机上） |
| `SANDBOX_PROVIDER` | `ags` | `docker` \| `ags` \| `cvm` |
| `SANDBOX_MAX_PER_USER` | `2` | 限免期默认上限为 2，本地 Docker 显式允许自定义时除外 |
| `SANDBOX_MAX_INSTANCES` | `20` | 平台硬顶，按限免用户数 × 2 估算 |
| `SANDBOX_IDLE_TTL_SEC` | `1800` | 空闲回收基准，忙碌状态按上文运行时复查结果处理 |
| `SANDBOX_PAUSED_TTL_SEC` | `86400` | 休眠实例保留时长，单位为秒 |
| `SANDBOX_CREDENTIAL_TTL_SEC` | `86400` | 沙箱中继令牌有效期；到期前 10 分钟（或 TTL 的 1/10）起，下一次 continue 换新沙箱 |
| `SANDBOX_CREATE_TIMEOUT_SEC` | `90` | 创建并等健康检查的上限 |
| `SANDBOX_CHECKPOINTS` | `auto` | `auto`：配了 `COS_*` 就开；`cos`：必须开（没配 COS 启动失败）；`off`：不做 |
| `SANDBOX_RUNTIME_STATE_PATHS` | 空 | 沙箱内要随 checkpoint 保存的绝对路径，逗号分隔；OpenCode v2.4.3 用 `/data/opencode`（SQLite 在 `/data/opencode/data/opencode/opencode.db`） |
| `SANDBOX_CHECKPOINT_INTERVAL_SEC` | `0` | 空闲（bound）沙箱的周期 checkpoint 间隔；0 = 只在回收前做。busy 的不做 |
| `SANDBOX_RUNTIME_IMAGE` | — | `remote` 时必填，如 `innoscale-opencode-runtime:<pinId>`；pin 从 tag 读出。**`ags` 下只用来读 pin 和端口**：实例从 `SANDBOX_AGS_TOOL_NAME` 指向的工具启动，实际镜像写在工具模板里，换镜像时更新已有工具 |
| `SANDBOX_DEFAULT_AGENT` | 不发 | 启动沙箱时作为 `INNOSCALE_DEFAULT_AGENT` 传给镜像入口，决定默认 agent。运行时镜像未收到该变量时启动 `bioeval`（评测模式，禁用 skill）；产品对话设为 `bioresearch`。只接受字母、数字、`_ . -`，最长 64 |
| `SANDBOX_RUNTIME_PIN` | 从 tag 推出 | 覆盖 pin |
| `SANDBOX_RUNTIME_PORT` | `4096` | 镜像内 OpenCode 监听端口 |
| `SANDBOX_RUNTIME_COMMAND` | 镜像默认 | 覆盖启动命令 |
| `SANDBOX_RUNTIME_HEALTH_PATH` | `/` | 健康检查路径，任何 < 500 的响应算就绪 |
| `SANDBOX_AGS_TOOL_NAME` | — | `ags` 时必填：本环境的沙箱工具名 |
| `SANDBOX_AGS_REGION` | `ap-shanghai` | |
| `SANDBOX_AGS_DOMAIN` | `{region}.tencentags.com` | 数据面域名 |
| `SANDBOX_AGS_INSTANCE_TIMEOUT` | `24h` | AGS 自动回收时限（最长 24h）；正常由 Broker 的空闲回收先动手 |
| `SANDBOX_AGS_WORKSPACE_MOUNT` | `workspace` | 工具里存工作区的挂载名 |
| `SANDBOX_AGS_PATH_MAP` | — | `ags` 时必填：`/research=/workspaces`，工作区路径 → 挂载内 SubPath |
| `SANDBOX_AGS_WORKSPACE_STORAGE` | — | 可选 JSON：`{"cos":{"bucketName","bucketPath"}}` 或 `{"cfs":{"fileSystemId","path"}}`；从快照 restore 时用来重新挂 L0 |
| `SANDBOX_AGS_DATA_STORAGE` | — | 可选 JSON，同上；从快照 restore 时挂 `/data/opencode` |
| `TENCENTCLOUD_SECRET_ID` / `_KEY` | — | `ags` 时必填，控制面用（SSM 物化），**不会进沙箱** |
| `SANDBOX_BREAKER_*` | 300s / 20 次 / 60s | 熔断窗口、最少样本、冷却 |
| `SANDBOX_DOCKER_ALLOWED` | `false` | 允许 docker provider（只在本地 env 模板里设） |
| `SANDBOX_DOCKER_NETWORK` | `innoscale-sandbox` | 容器加入的网络 |
| `SANDBOX_DOCKER_ENDPOINT` | `network` | `network`：直连容器 IP；`published`：发布到 127.0.0.1（Docker Desktop） |
| `SANDBOX_DOCKER_PATH_MAP` | 空 | `/research=/data/innoscale/research`，把工作区路径映射成宿主机挂载源；不在映射内的路径拒绝挂载 |
| `SANDBOX_DOCKER_DISK_QUOTA` | `false` | 加 `--storage-opt size=10G` |
| `SANDBOX_DOCKER_ISOLATION` | `required` | `required`：网络必须由 `host/sandbox-network.sh` 建好；`off`：仅测试 |
