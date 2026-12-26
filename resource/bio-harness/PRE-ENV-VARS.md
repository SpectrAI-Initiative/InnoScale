# `v2.4.3-bio17` 预发/线上环境变量规范与密钥隔离方案

> **适用范围**：`innoscale-opencode-runtime:v2.4.3-bio17` 运行时镜像及控制面（Broker / Gateway / LLM Relay / AGS）预发与线上集成。  
> **审计基线**：镜像内 `/usr/local/bin/innoscale-opencode-entrypoint`、`innoscale-opencode-healthcheck`、`/opt/innoscale/bio-harness/{tencent_search_mcp.py,deepseek_search_mcp.py,bio_tools.py,harness-config.json,plugins/*/index.js}`、`/opt/innoscale/bio-python/sitecustomize.py`、`innoscale_mcp_compat.py` 及控制面 `apps/api/src/{config.ts,deps.ts,broker/{config.ts,credentials.ts,providers/ags.ts}}`、`config/secrets/docker.pre.env`（仅变量名）、`deploy/squid/`。  
> **合规声明**：本文档仅包含环境变量名、作用范围与配置契约，不含任何真实密钥、静态凭据或本地环境路径。

---

## 1. 概览与安全设计原则

`v2.4.3-bio17` 沙箱内，OpenCode 服务端与 Agent 的 `shell` 工具默认运行在同一非特权用户（`uid=1000` / `opencode`）下。尽管镜像入口脚本已做多重加固——包括将配置渲染至 root 只读目录（`/etc/opencode/` 与 `/run/innoscale-opencode/config/`，权限 `0750/0640`）、启动前对 `INNOSCALE_RELAY_*` / `INNOSCALE_SEARCH_*` / `TENCENT_WSA_*` / `TENCENTCLOUD_*` 执行 `unset`、通过补丁在服务读入后清除 `OPENCODE_SERVER_PASSWORD`、以及将搜索凭据仅隔离注入 `.mcp.servers.web.environment`——但**同 uid 进程仍具备主动读取本用户可读配置文件或 `/proc/<pid>/environ` 的能力边界**。

因此，预发及线上环境必须严格遵守以下密钥隔离原则：

1. **长期静态密钥绝不进入沙箱**：所有上游长期密钥（大模型供应商 Key、腾讯云 CAM 永久 AK/SK、腾讯云元宝搜索固定 API Key、数据库/COS/OIDC/SCP Hub 平台主密钥）统一存放在腾讯云 **SSM（凭据管理）** 中，仅由控制面在启动时物化并驻留控制面内存。
2. **控制面硬门禁兜底**：控制面 `apps/api/src/broker/config.ts` 的 `assertRuntimeEnvAllowed()` 已强制拦截一切形如 `*_API_KEY`、`*_SECRET`、`*_PASSWORD`、`*_TOKEN`、`*_PRIVATE_KEY` 以及 `TENCENTCLOUD_*` / `COS_*` / `AUTH_*` / `DATABASE_*` 的变量进入沙箱，当前仅放行短效 `INNOSCALE_RELAY_*` 与单箱派生 `OPENCODE(_SERVER)_PASSWORD`。任何新增外调能力均不得放宽该红线去透传长期静态密钥。
3. **沙箱只持短效、单箱绑定令牌或走内网代理**：沙箱通过 VPC 内网访问控制面代理端点（LLM Relay / 统一 Search Gateway），仅携带与 `sandboxId`、`userId`、有限 TTL 强绑定的短效令牌；沙箱销毁或密钥轮换后令牌立即失效，无法跨箱重放。
4. **认证向 Ed25519 Runtime Ticket 演进**：控制面持私钥按请求签发 30 秒短效 `EdDSA` JWT，沙箱仅接收非敏感公钥 `INNOSCALE_TICKET_PUBLIC_KEY`，彻底消除静态密码暴露面。

---

## 2. 预发环境环境变量清单（仅列名与用途）

> **关于 `*_FILE` 约定**：`INNOSCALE_RELAY_API_KEY`、`OPENCODE_SERVER_PASSWORD`、`INNOSCALE_TICKET_PUBLIC_KEY` 均支持同名加 `_FILE` 后缀指向只读挂载文件（自动去除行尾 `\r`），避免值出现在容器 inspect 配置中。

### A. 控制面 / 沙箱调度与基础配置

| 变量名 | 作用范围（控制面/沙箱） | 是否必填 | 是否敏感密钥 | 用途与默认值 |
|---|---|---|---|---|
| `CONTROL_PLANE_ENV` | 控制面 | 预发建议必填 | 否 | 控制面环境隔离作用域（预发填 `pre`），防止与生产互相复用或回收沙箱绑定 |
| `AGENT_RUNTIME` | 控制面 | 否 | 否 | Agent 运行时类型，默认 `opencode`（当前唯一支持值） |
| `SANDBOX_MODE` | 控制面 | 预发必填 | 否 | 沙箱调度模式：`off` \| `remote`（默认 `off`；`local_exec` 被拒绝） |
| `SANDBOX_PROVIDER` | 控制面 | 否 | 否 | 供给后端：`ags`（默认，预发/线上）\| `docker`（仅本地）\| `cvm` |
| `SANDBOX_RUNTIME_IMAGE` | 控制面 | `remote` 时必填 | 否 | 运行时镜像标识（如 `innoscale-opencode-runtime:v2.4.3-bio17`）；`ags` 模式下仅用于解析 pin 与端口，实际镜像以 AGS 工具模板为准 |
| `SANDBOX_RUNTIME_PIN` | 控制面 | 否 | 否 | 覆盖从 `SANDBOX_RUNTIME_IMAGE` tag 解析出的运行时 pin ID |
| `OPENCODE_RUNTIME_PIN` | 控制面 | 否 | 否 | 控制面记录的 OpenCode 运行时版本号，默认 `2.4.3` |
| `SANDBOX_RUNTIME_PORT` | 控制面 | 否 | 否 | 沙箱内 OpenCode 监听端口，默认 `4096` |
| `SANDBOX_RUNTIME_HEALTH_PATH` | 控制面 | 否 | 否 | Broker 健康探测路径，默认 `/`（预发常用 `/api/info`，HTTP `< 500` 即就绪） |
| `SANDBOX_RUNTIME_STATE_PATHS` | 控制面 | 否 | 否 | Checkpoint 持久化的沙箱内绝对路径（逗号分隔），默认空；OpenCode 预发填 `/data/opencode` |
| `SANDBOX_RUNTIME_COMMAND` | 控制面 | 否 | 否 | 覆盖容器启动命令，默认留空沿用镜像入口 |
| `SANDBOX_AGS_TOOL_NAME` | 控制面 | `ags` 时必填 | 否 | 腾讯云 AGS 工具模板名（绑定 `bio17` 镜像、4C/8Gi、COS 挂载与 49983 探针）；升级镜像须先建新工具再切换 |
| `SANDBOX_AGS_REGION` | 控制面 | 否 | 否 | AGS 所属地域，默认 `ap-shanghai` |
| `SANDBOX_AGS_DOMAIN` | 控制面 | 否 | 否 | AGS 数据面访问域名，默认 `{SANDBOX_AGS_REGION}.tencentags.com` |
| `SANDBOX_AGS_INSTANCE_TIMEOUT` | 控制面 | 否 | 否 | AGS 实例平台侧自动停止兜底时限（最大 `24h`），默认 `24h` |
| `SANDBOX_AGS_WORKSPACE_MOUNT` | 控制面 | 否 | 否 | AGS 工具模板中工作区存储挂载名称，默认 `workspace` |
| `SANDBOX_AGS_PATH_MAP` | 控制面 | `ags` 时必填 | 否 | 逻辑工作区路径到 AGS 挂载 SubPath 的映射（形如 `/research=/workspaces`），未匹配路径拒绝挂载 |
| `SANDBOX_AGS_WORKSPACE_STORAGE` | 控制面 | 快照恢复必填 | 否 | JSON 配置（`{"cos":{...}}` 或 `{"cfs":{...}}`），快照恢复时重挂 `/workspace`，须与工具模板 COS 桶一致 |
| `SANDBOX_AGS_DATA_STORAGE` | 控制面 | 否 | 否 | 快照恢复时挂载 `/data/opencode` 的 JSON 配置；**严禁设为 COS**（virtiofs 拒 `chmod` 会导致 SQLite 启动失败），留空或用 CFS |
| `SANDBOX_CHECKPOINTS` | 控制面 | 否 | 否 | Checkpoint 策略：`auto`（默认，有 COS 即开）\| `cos`（强依赖）\| `off` |
| `SANDBOX_CHECKPOINT_INTERVAL_SEC` | 控制面 | 否 | 否 | 空闲沙箱周期 checkpoint 间隔秒数，默认 `0`（仅回收前触发） |
| `SANDBOX_DEFAULT_AGENT` | 控制面 | 预发建议必填 | 否 | 控制面校验后透传为沙箱 `INNOSCALE_DEFAULT_AGENT`；预发/产品设 `bioresearch` 以启用全部 skills |
| `SANDBOX_DEFAULT_TIER` | 控制面 | 否 | 否 | 默认沙箱规格档位，默认 `general` |
| `SANDBOX_MAX_PER_USER` | 控制面 | 否 | 否 | 单用户并发沙箱上限，默认 `2`（限免期硬顶为 `2`） |
| `SANDBOX_MAX_INSTANCES` | 控制面 | 否 | 否 | 平台全局活跃沙箱上限，默认 `20` |
| `SANDBOX_IDLE_TTL_SEC` | 控制面 | 否 | 否 | 空闲沙箱暂停回收阈值秒数，默认 `1800` |
| `SANDBOX_PAUSED_TTL_SEC` | 控制面 | 否 | 否 | 已暂停沙箱释放前保留秒数，默认 `86400` |
| `SANDBOX_CREATE_TIMEOUT_SEC` | 控制面 | 否 | 否 | 创建并等待就绪的最大秒数，默认 `90` |
| `SANDBOX_BREAKER_WINDOW_SEC` | 控制面 | 否 | 否 | 沙箱创建熔断统计窗口秒数，默认 `300` |
| `SANDBOX_BREAKER_MIN_SAMPLES` | 控制面 | 否 | 否 | 触发熔断的最小样本数，默认 `20` |
| `SANDBOX_BREAKER_COOLDOWN_SEC` | 控制面 | 否 | 否 | 熔断冷却恢复秒数，默认 `60` |
| `SANDBOX_DOCKER_ALLOWED` | 控制面（仅本地） | 否 | 否 | 是否允许 `docker` provider，默认 `false`（**预发/线上严禁开启**） |
| `SANDBOX_DOCKER_NETWORK` | 控制面（仅本地） | 否 | 否 | 本地 Docker 沙箱网络名，默认 `innoscale-sandbox` |
| `SANDBOX_DOCKER_ENDPOINT` | 控制面（仅本地） | 否 | 否 | 本地 Docker 访问模式：`network`（默认）\| `published` |
| `SANDBOX_DOCKER_PATH_MAP` | 控制面（仅本地） | 否 | 否 | 本地 Docker 宿主机挂载路径映射，默认空 |
| `SANDBOX_DOCKER_DISK_QUOTA` | 控制面（仅本地） | 否 | 否 | 是否强制 `--storage-opt` 磁盘配额，默认 `false` |
| `SANDBOX_DOCKER_ISOLATION` | 控制面（仅本地） | 否 | 否 | 本地 Docker 网络隔离要求：`required`（默认）\| `off` |
| `OPENCODE_FORCE_DENY` | 控制面 | 否 | 否 | Gateway 在每次会话规则末尾强制追加拒绝的工具动作列表（逗号分隔），默认空 |
| `INNOSCALE_DEFAULT_AGENT` | 沙箱 | 否 | 否 | 运行时默认 Agent；不传时 `harness-config.json` 默认为 `bioeval`（禁 `skill`），由控制面通过 `SANDBOX_DEFAULT_AGENT=bioresearch` 切为科研模式 |
| `INNOSCALE_ENVD` | 沙箱（AGS 模板） | AGS 必填 `on` | 否 | 设为 `on` 时以 root 启动 `/usr/bin/envd`（监听 `49983` 供 AGS 探针与 exec 使用），启动前自动清空 Relay/Search/WSA/Password 环境变量；默认 `off` |
| `INNOSCALE_SANDBOX_ID` | 沙箱（Broker 注入） | 启用 Ticket 时必填 | 否 | 沙箱实例唯一 ID，供 Runtime Ticket 校验 `sandboxId` claim |
| `PORT` | 沙箱 | 否 | 否 | OpenCode 服务监听端口（`healthcheck` 同步读取），默认 `4096` |
| `INNOSCALE_HOSTNAME` | 沙箱 | 否 | 否 | OpenCode 服务绑定地址，默认 `0.0.0.0` |
| `INNOSCALE_WORKSPACE_DIR` | 沙箱 | 否 | 否 | 工作区根目录及请求路径围栏边界，默认 `/workspace` |
| `INNOSCALE_WORKSPACE_READ_ONLY` | 沙箱 | 否 | 否 | 非空（如 `1`）时跳过 `/workspace` 可写检查，适用于只读工作区配合 worktree 模式 |
| `INNOSCALE_DATA_DIR` | 沙箱 | 否 | 否 | OpenCode 数据根目录，默认 `/data/opencode`（自动派生 `XDG_{DATA,CONFIG,CACHE,STATE}_HOME`） |
| `INNOSCALE_BIO_HARNESS_DIR` | 沙箱 | 否 | 否 | Bio harness 安装目录，默认 `/opt/innoscale/bio-harness` |
| `INNOSCALE_BIO_CONFIG` | 沙箱 | 否 | 否 | Bio harness OpenCode 配置片段路径，默认 `$INNOSCALE_BIO_HARNESS_DIR/harness-config.json` |
| `INNOSCALE_BIO_USER_CONFIG_DIR` | 沙箱 | 否 | 否 | Root 渲染只读用户配置的目录（导出为 `OPENCODE_CONFIG_DIR`），默认 `/run/innoscale-opencode/config` |
| `INNOSCALE_BIO_SEED` | 沙箱 | 否 | 否 | 是否自动在 `/workspace` 补种 `bio_tools.py`、`deepseek_search_mcp.py` 及 `.skills` 软链，`on`（默认）\| `off` |
| `INNOSCALE_PERMISSIONS` | 沙箱 | 否 | 否 | JSON 数组 `{action, resource, effect}`，会话默认权限规则，默认 `[]` |
| `INNOSCALE_POLICIES` | 沙箱 | 否 | 否 | JSON 数组 `{action, resource, effect}`，会话不可放宽的强制策略，默认 `[]` |
| `INNOSCALE_CORS_ORIGINS` | 沙箱 | 否 | 否 | 逗号分隔的 CORS 来源列表，透传给 `opencode serve --cors`；经 Gateway 同源访问时留空 |
| `INNOSCALE_GIT_USER_NAME` | 沙箱 | 否 | 否 | 沙箱全局 `git user.name`，默认 `InnoScale Sandbox` |
| `INNOSCALE_GIT_USER_EMAIL` | 沙箱 | 否 | 否 | 沙箱全局 `git user.email`，默认 `sandbox@innoscale.invalid` |
| `OPENCODE_DISABLE_MODELS_FETCH` | 沙箱 | 否 | 否 | 加固默认 `1`，禁止拉取公网模型目录 |
| `OPENCODE_CONFIG_PROJECT_DISABLE` | 沙箱 | 否 | 否 | 加固默认 `1`，忽略工作区内的 `opencode.json` 防止提示/工具注入 |
| `OPENCODE_DISABLE_FREE_MODELS` | 沙箱 | 否 | 否 | 加固默认 `1`，从目录剔除 OpenCode 内置免密钥模型 |
| `OPENCODE_DISABLE_CLAUDE_CODE` | 沙箱 | 否 | 否 | 加固默认 `1`，关闭 `$HOME/.claude` 配置兼容加载 |
| `INNOSCALE_PIN` | 沙箱（镜像内置） | 镜像固化 | 否 | 镜像 pin 标识（`v2.4.3`），仅日志展示，勿外部覆盖 |
| `OPENCODE_VERSION` | 沙箱（镜像内置） | 镜像固化 | 否 | 镜像内置 OpenCode 版本号（`2.4.3`），仅日志展示 |
| `BIOAGENT_HARNESS_VARIANT` | 沙箱（镜像内置） | 镜像固化 | 否 | Harness 变体标识（`v65-oc-qw4`） |
| `INNOSCALE_BIO_CASES_DIR` | 沙箱（镜像内置） | 镜像固化 | 否 | 只读输入样例目录（`/opt/innoscale/bio-cases`，仅含 `input/`） |
| `MPLCONFIGDIR` | 沙箱（镜像内置） | 镜像固化 | 否 | Matplotlib 字体缓存路径（`/tmp/.matplotlib`），避免旧卷缓存覆盖镜像内置 CJK 字体 |
| `BUN_RUNTIME_TRANSPILER_CACHE_PATH` | 沙箱（镜像内置） | 镜像固化 | 否 | 设为 `0` 禁用 Bun 转译缓存落盘 |

> **说明**：`INNOSCALE_ENVD_STARTED`、`INNOSCALE_KEPT_CONFIG`、`INNOSCALE_HOST_CONFIG`、`INNOSCALE_BIO_USER_CONFIG` 为入口脚本 root→uid 1000 二次交接内部变量，外部传入会被忽略并清除；`docker.pre.env` 中其余控制面业务基础设施变量（`DATABASE_URL`、`BILLING_DATABASE_URL`、`AUTH_SECRET`、`AUTH_OIDC_*`、`COS_*`、`BILLING_*`、`PUBLISH_PORT`、`HOST_WORKSPACE_PATH`、`WORKSPACE_ROOTS`、`PRE_RELAY_BIND`、`PRE_ENV_FILE_REL`）仅驻留控制面，由 SSM 物化且永不进入沙箱。

---

### B. 模型中继与认证

| 变量名 | 作用范围（控制面/沙箱） | 是否必填 | 是否敏感密钥 | 用途与默认值 |
|---|---|---|---|---|
| `RELAY_UPSTREAM_API_KEY` | 控制面（SSM） | 与 `DEEPSEEK_API_KEY` 二选一必填 | **是（严禁进沙箱）** | 控制面 LLM Relay 访问上游推理服务的真实 API Key（优先于 `DEEPSEEK_API_KEY`） |
| `DEEPSEEK_API_KEY` | 控制面（SSM） | 未设上一项时必填 | **是（严禁进沙箱）** | 控制面兼容的上游模型供应商 API Key，作为 `RELAY_UPSTREAM_API_KEY` 回退值 |
| `RELAY_UPSTREAM_BASE_URL` | 控制面 | 否 | 否 | 控制面 Relay 转发目标上游地址，缺省回退 `DEEPSEEK_BASE_URL` 或 `https://tokenhub.tencentmaas.com/v1` |
| `DEEPSEEK_BASE_URL` | 控制面 | 否 | 否 | 上游模型基地址兼容变量（空串视为未设置） |
| `TOKENHUB_SECRET_ID` | 控制面（SSM） | 使用 TokenHub 时必填 | **是（严禁进沙箱）** | 腾讯云 TokenHub 认证 SecretId |
| `TOKENHUB_SECRET_KEY` | 控制面（SSM） | 使用 TokenHub 时必填 | **是（严禁进沙箱）** | 腾讯云 TokenHub 认证 SecretKey |
| `TOKENHUB_REGION` | 控制面 | 使用 TokenHub 时必填 | 否 | 腾讯云 TokenHub 地域 |
| `LLM_PROVIDER` | 控制面 | 否 | 否 | 控制面默认大模型供应商标识 |
| `LLM_MODEL` | 控制面 | 否 | 否 | 控制面默认模型名；`SANDBOX_RELAY_MODEL` 未设时作为沙箱 `INNOSCALE_RELAY_MODEL` 回退值 |
| `RELAY_KEY` | 控制面（SSM） | 必填 | **是（严禁进沙箱）** | 控制面签发与验签沙箱短效 `isr1.*` Relay Token 的 HMAC-SHA256 主密钥 |
| `RELAY_EXT_ALLOW` | 控制面（仅预发 nginx） | 否（用完须清空） | 否 | 预发外部调试 Relay 入口的 nginx 来源 IP 白名单（生产不含此项） |
| `RELAY_EXT_KEY` | 控制面（仅预发 nginx） | 否（用完须清空） | **是** | 预发外部调试代持密钥，避免外发真实 `RELAY_KEY`（生产不含此项） |
| `RELAY_MODEL_MAP` | 控制面 | 否 | 否 | Relay 转发前模型名重写映射（`from=to,from2=to2`），默认空 |
| `RELAY_FIRST_BYTE_TIMEOUT_MS` | 控制面 | 否 | 否 | Relay 等待上游首字节超时毫秒数，默认 `60000` |
| `RELAY_MAX_RETRIES` | 控制面 | 否 | 否 | Relay 上游失败最大重试次数（`0..10`），默认 `2` |
| `SANDBOX_RELAY_BASE_URL` | 控制面 | 预发必填 | 否 | 控制面注入给沙箱的 `INNOSCALE_RELAY_BASE_URL`（如 `http://<预发机内网IP>:8787/relay/v1`），默认 `http://api:${PORT}/relay/v1` |
| `SANDBOX_RELAY_MODEL` | 控制面 | 否 | 否 | 控制面注入给沙箱的 `INNOSCALE_RELAY_MODEL`，缺省取 `LLM_MODEL` |
| `SANDBOX_SCP_BASE_URL` | 控制面 | **预发/线上必填** | 否 | 控制面注入给沙箱的 `INNOSCALE_SCP_BASE_URL`（如 `http://<预发机内网IP>:8787/scp/v1`），默认 `http://api:${PORT}/scp/v1`。**默认值对 AGS 沙箱不成立**：`api` 是 compose 服务名，只在控制面所在的 compose 网络内可解析，而 AGS 沙箱经 VPC 连接器访问私网 IP；沙箱又带着 `HTTP_PROXY=http://<内网IP>:3128`，于是该请求被交给 squid，squid 解析不了 `api`，**skill 侧看到的是 403，不是连接失败**。2026-12-23 实测：补此变量后同一调用返回 200。`NO_PROXY` 已含该内网 IP，所以填私网地址即直连、不过 squid |
| `SANDBOX_CREDENTIAL_TTL_SEC` | 控制面 | 否 | 否 | `broker/credentials.ts` 签发短效 Relay Token 的有效期秒数，默认 `86400`（到期前 10% 或 10 分钟触发换箱续期） |
| `OPENCODE_PASSWORD` | 控制面（SSM） | 必填（未纯 Ticket 前） | **是（主密钥严禁原样进沙箱）** | 控制面按 `sandboxId` HMAC 派生单箱口令 `sbp_*` 的主密钥 |
| `OPENCODE_BASE_URL` | 控制面（仅静态 sidecar） | 否 | 否 | 非 Broker 模式下固定 sidecar 地址，默认 `http://opencode:4096` |
| `OPENCODE_SANDBOX_ID` | 控制面（仅静态 sidecar） | 否 | 否 | 非 Broker 模式映射表记录的静态 ID，默认 `static-sidecar` |
| `INNOSCALE_RELAY_BASE_URL` | 沙箱（控制面注入） | **必填** | 否 | OpenAI 兼容 Relay 地址（**必须含 `/v1`**），缺失时入口以退出码 `64` 终止 |
| `INNOSCALE_RELAY_API_KEY` | 沙箱（Broker 签发） | **必填**（支持 `_FILE`） | **是（短效受限令牌）** | 按沙箱签发的短效 `isr1.*` Bearer Token；入口写入 root 只读配置后即 `unset`（`credentials.ts` 同步发旧名 `INNOSCALE_RELAY_KEY` 兼容本地 sidecar） |
| `INNOSCALE_RELAY_API_KEY_FILE` | 沙箱 | 与上一项二选一 | **是（短效凭据路径）** | 指向挂载的短效 Relay 令牌文件（避免令牌留存于容器 inspect） |
| `INNOSCALE_RELAY_KEY` | 沙箱（兼容旧模板） | 否 | **是（短效受限令牌）** | `credentials.ts` 为兼容静态 `deploy/opencode/opencode.json` 同步注入的同名令牌；`bio17` 入口脚本以 `INNOSCALE_RELAY_API_KEY` 为准 |
| `INNOSCALE_RELAY_MODEL` | 沙箱（控制面注入） | 否 | 否 | 沙箱请求 Relay 时携带的模型 ID，镜像默认 `innoscale-relay`（控制面须显式下发目标模型名） |
| `INNOSCALE_RELAY_CONTEXT` | 沙箱 | 否 | 否 | Relay 模型上下文窗口 token 上限（正整数），默认 `1000000` |
| `INNOSCALE_RELAY_OUTPUT` | 沙箱 | 否 | 否 | Relay 模型单次回复最大 token 数（正整数），`bio13+` 默认 `32768`（防推理思考占满输出限额） |
| `INNOSCALE_RELAY_REASONING_EFFORT` | 沙箱 | 否 | 否 | 附加在每次 chat 请求体的 `reasoning_effort`，默认 `high`；设为 `off` / `none` / 空串则不发送 |
| `OPENCODE_SERVER_PASSWORD` | 沙箱（Broker 派生） | 与 Ticket 公钥二选一必填 | **是（单箱派生口令）** | 沙箱 Basic Auth 口令（`sbp_*`）；服务读取后经补丁 0002 自删环境变量；若全面切至 Runtime Ticket 可留空（服务端自生成不可知随机密码） |
| `OPENCODE_SERVER_PASSWORD_FILE` | 沙箱 | 与上一项二选一 | **是（口令文件路径）** | 挂载方式传入服务口令，入口与 `healthcheck` 均支持 |
| `INNOSCALE_TICKET_PUBLIC_KEY` | 沙箱 | 与服务口令二选一必填 | 否（公钥） | 控制面签发 Ed25519 Runtime Ticket（JWT `EdDSA`）的验签公钥（PEM 或 32 字节 base64url）；启用时须同时设 `INNOSCALE_SANDBOX_ID` |
| `INNOSCALE_TICKET_PUBLIC_KEY_FILE` | 沙箱 | 否 | 否 | 通过挂载文件读取 Ed25519 验签公钥 |

> **Relay 兼容性提示**：当 `budget-guard` 触发最终工具硬锁（`lockMode: "remove"`）时，OpenCode 可能发出 `"tools": []` 的请求；控制面 Relay 转发前应剥离空 `tools` 与 `tool_choice` 字段，避免部分推理引擎返回 HTTP 400。

---

### C. 联网搜索与外部科研 API 密钥（核心：建议统一外置）

`entrypoint.bio17.sh` 的搜索模式判定优先级为：**`deepseek`（仅 loopback 边车） > `tencent`（`web_search` MCP，bio17 推荐） > `websearch`（OpenCode 内置，默认 `tinyfish`）**。启用 `tencent` 模式时，入口脚本仅把搜索凭据注入 root 只读配置的 `.mcp.servers.web.environment`，随后从 OpenCode 主进程环境变量彻底 `unset`，并全局禁用内置 `websearch`。

| 变量名 | 作用范围（控制面/沙箱） | 是否必填 | 是否敏感密钥 | 用途与默认值 |
|---|---|---|---|---|
| `INNOSCALE_SEARCH_URL` | 沙箱（控制面注入） | 方案 1 必填 | 否 | 统一搜索代理端点（`tencent_search_mcp.py` 认证优先级 #1，如 `http://<预发机内网IP>:8787/search/v1/SearchPro`）；设值即启用 `web_search` MCP |
| `INNOSCALE_SEARCH_API_KEY` | 沙箱（控制面签发短效令牌） | 方案 1 强烈建议必填 | **是（应为短效令牌）** | 请求 `INNOSCALE_SEARCH_URL` 的 `Authorization: Bearer` 令牌；由入口隔离注入 MCP 环境后 `unset`（**注意**：当前 `broker/config.ts` 会拦截 `*_API_KEY`，采用方案 1 时须在 Broker 侧仅对控制面自签短效搜索令牌放行，或复用 `INNOSCALE_RELAY_API_KEY` 同源验签） |
| `TENCENT_WSA_API_KEY` | 控制面（SSM，**不建议进沙箱**） | Bearer 直连模式必填 | **是** | 腾讯云元宝搜索（`api.wsa.cloud.tencent.com/SearchPro`）静态 Bearer Key（`tencent_search_mcp.py` 优先级 #2）；生产/预发应仅由控制面代理持有 |
| `TENCENT_WSA_SECRET_ID` | 控制面 / 沙箱（仅方案 2 STS） | CAM TC3 模式必填 | **是** | 腾讯云元宝搜索（`wsa.tencentcloudapi.com` `SearchPro` `2025-05-08`）TC3 签名 SecretId（优先级 #3）；仅方案 2 过渡期由控制面通过 STS `AssumeRole` 下发临时 ID，严禁永久 AK 进沙箱 |
| `TENCENT_WSA_SECRET_KEY` | 控制面 / 沙箱（仅方案 2 STS） | CAM TC3 模式必填 | **是** | 同上，TC3 签名临时 SecretKey（严禁永久 SK 进沙箱） |
| `TENCENT_WSA_TOKEN` | 沙箱（仅方案 2 STS） | STS 临时凭据时必填 | **是（短效 STS Token）** | 腾讯云 STS 临时会话令牌，以 `X-TC-Token` 请求头随临时 AK/SK 发送 |
| `TENCENTCLOUD_SECRET_ID` | 控制面（SSM，**严禁进沙箱**） | 控制面 AGS/SSM 必填 | **是** | 控制面调用腾讯云 AGS 与 SSM 的 CAM 子账号凭据；`tencent_search_mcp.py` 虽支持其作兜底，但 `assertRuntimeEnvAllowed()` 已硬拦截，严禁进入沙箱 |
| `TENCENTCLOUD_SECRET_KEY` | 控制面（SSM，**严禁进沙箱**） | 控制面 AGS/SSM 必填 | **是** | 同上，控制面 CAM SecretKey，严禁进入沙箱 |
| `TENCENTCLOUD_TOKEN` | 沙箱（不推荐） | 否 | **是（STS Token）** | `tencent_search_mcp.py` 对 `TENCENT_WSA_TOKEN` 的兜底读取名；过渡期应改用语义隔离的 `TENCENT_WSA_TOKEN` |
| `DSH_SEARCH_BASE_URL` | 沙箱（仅离线评测边车） | 否 | 否 | 仅接受 `http://127.0.0.1:<port>/v1/tools`（源码硬校验且显式绕开代理）；预发/线上无此边车，保持未设置 |
| `DSH_SEARCH_API_KEY` | 沙箱（仅离线评测边车） | 否 | **是** | 本地评测边车 Bearer Token；预发/线上保持未设置 |
| `INNOSCALE_WEBSEARCH_PROVIDER` | 沙箱 | 否 | 否 | 未启用 `deepseek`/`tencent` 模式时，指定 OpenCode 内置 `websearch` 供应商（`tinyfish` 默认免 Key / `tavily` / `exa` / `firecrawl` / `parallel`） |
| `TAVILY_API_KEY` | 沙箱（仅内置 `websearch`） | 否 | **是** | OpenCode 内置 `websearch`（Tavily）凭证；启用 `tencent` 搜索时无效，无需配置 |
| `EXA_API_KEY` | 沙箱（仅内置 `websearch`） | 否 | **是** | OpenCode 内置 `websearch`（Exa）凭证；启用 `tencent` 搜索时无效，无需配置 |
| `FIRECRAWL_API_KEY` | 沙箱（仅内置 `websearch`） | 否 | **是** | OpenCode 内置 `websearch`（Firecrawl）凭证；启用 `tencent` 搜索时无效，无需配置 |
| `PARALLEL_API_KEY` | 沙箱（仅内置 `websearch`） | 否 | **是** | OpenCode 内置 `websearch`（Parallel）凭证；启用 `tencent` 搜索时无效，无需配置 |
| `TINYFISH_API_KEY` | 沙箱（仅内置 `websearch`） | 否 | **是** | OpenCode 内置 `websearch`（TinyFish）可选凭证（不设则走 keyless）；启用 `tencent` 搜索时无效 |
| `SCP_HUB_API_KEY` | 控制面（SSM，**已改为网关代持**） | 否 | **是** | 本文建议的代持已于 2026-12-21 落地为 `/scp/v1/mcp/:id/:name`，见 §3.1。沙箱不再读本变量，改为用 `INNOSCALE_SCP_BASE_URL` + 短效 `INNOSCALE_RELAY_API_KEY` 调网关，由网关注入 `SCP-HUB-API-KEY`；196 个 skills 内写死的 Key 与请求头已在镜像构建期清除。**注**：本变量以 `_API_KEY` 结尾，`assertRuntimeEnvAllowed()` 本就会拒绝它进入沙箱，所以旧的「读环境变量」实现在任何配置下都不可能生效，这正是此前一律 401 的真因 |
| `NCBI_API_KEY` | 沙箱 / 建议代理外置 | 否 | **是** | `bio_tools.py`、`sitecustomize.py`（自动为 `requests`/`urllib`/`httpx` 对 NCBI E-utilities 注入 `api_key`）及部分 skills 读取；不设默认 3 req/s，设置后提至 10 req/s；建议仅在高频限流时经控制面 NCBI 代理统一附加，不直接下发长期 Key |
| `NCBI_EMAIL` | 沙箱（仅个别 skill 脚本） | 否 | 否 | 个别内置生物 skills 调用 Biopython `Entrez.email` 时可选读取的联系邮箱 |

> **代码审计核实结论（`bio_tools.py` API Key 覆盖范围）**：经对 `v2.4.3-bio17` 镜像内 `/opt/innoscale/bio-harness/bio_tools.py` 逐行 AST 扫描确认，该工具**仅识别 `NCBI_API_KEY`**，**并未读取 `S2_API_KEY`**（Semantic Scholar 当前采用匿名 1.05s 限速请求）、`ELSEVIER_API_KEY`、`PATENTSVIEW_API_KEY`、`OPENALEX_API_KEY` 或 `UNPAYWALL_EMAIL`。预发环境**无需**为 `bio17` 额外配置 `S2_API_KEY`；若后续接入 Semantic Scholar / Elsevier 等收费或高配额 Key，同样应直接落在控制面科研 API 代理层，而非写入沙箱。

---

### D. 代理与运行时调优 / 评测开关

| 变量名 | 作用范围（控制面/沙箱） | 是否必填 | 是否敏感密钥 | 用途与默认值 |
|---|---|---|---|---|
| `HTTP_PROXY` / `http_proxy` | 沙箱（AGS 模板/控制面） | 预发 VPC 出网必填 | 否 | 正向代理地址（如 `http://<预发机内网IP>:3128`）；`bio_tools.py`、`tencent_search_mcp.py` 及标准客户端均继承生效 |
| `HTTPS_PROXY` / `https_proxy` | 沙箱（AGS 模板/控制面） | 预发 VPC 出网必填 | 否 | HTTPS 正向代理地址（CONNECT 443 直通，**严禁做 TLS MITM 解密**，否则 `bench-guard` 会拦截禁用证书校验的命令） |
| `NO_PROXY` / `no_proxy` | 沙箱（AGS 模板/控制面） | 预发必填 | 否 | 绕过代理地址列表（须包含 `127.0.0.1,localhost,::1,<预发机内网IP>`，确保直连控制面 Relay 与 Search Gateway）；`sitecustomize.py` 与 `bio_tools.py` 会自动将 `[::1]` 规范化为 `::1` 以兼容 `httpx` |
| `SSL_CERT_FILE` | 沙箱 | 否 | 否 | 自定义 CA 信任根证书文件；未设置且 OpenSSL 默认库为空时，`sitecustomize.py` 自动指向 `certifi.where()` 并联动回填 `REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`、`NODE_EXTRA_CA_CERTS` |
| `REQUESTS_CA_BUNDLE` | 沙箱 | 否 | 否 | Python `requests` CA 根证书路径（由 `sitecustomize.py` 按需自动回填） |
| `CURL_CA_BUNDLE` | 沙箱 | 否 | 否 | `curl` CA 根证书路径（由 `sitecustomize.py` 按需自动回填） |
| `NODE_EXTRA_CA_CERTS` | 沙箱 | 否 | 否 | Node.js 附加 CA 根证书路径（由 `sitecustomize.py` 按需自动回填） |
| `BIOAGENT_MAX_REQUESTS` | 沙箱 | 否 | 否 | 单题/单 episode 模型调用次数预算上限（`budget-guard` 与 `seq-options` 读取，主代理与 `verifier` 共享），默认 `64` |
| `BIOAGENT_TIME_LIMIT_S` | 沙箱 | 否 | 否 | 单题/单 episode 墙钟时间上限秒数（`budget-guard`、`seq-options`、`sync-subagent` 读取），默认 `3600` |
| `BIOAGENT_DEADLINE_UNIX` | 沙箱（仅评测 runner） | 否（**预发勿设**） | 否 | 进程级绝对 Unix 秒级截止时间戳；一旦设置则禁用按 session 重置预算周期，预发/线上长驻沙箱必须留空 |
| `BIOAGENT_EPISODE_PER_SESSION` | 沙箱 | 否 | 否 | `budget-guard` 是否为每个新建主 session 重置独立预算周期，默认开启（设为 `0` 关闭） |
| `BIOAGENT_SLOW_GUARD` | 沙箱 | 否 | 否 | `budget-guard` 慢请求动态收尾保护开关，默认开启（设为 `0` 关闭） |
| `BIOAGENT_SEQ_OPTIONS` | 沙箱（仅评测开关） | 否（预发留空） | 否 | 设为 `1` 时启用 `seq-options` 多命题选择题逐项盲审插件（仅在容器首个 session 启动前初始化生效） |
| `BIOAGENT_SYNC_SUBAGENT` | 沙箱 | 否 | 否 | `sync-subagent` 同步等待子代理完成插件开关，默认开启（设为 `0` 关闭） |
| `BIOAGENT_SUBAGENT_TIMEOUT_S` | 沙箱 | 否 | 否 | `sync-subagent` 单次子代理调用等待超时秒数，默认 `900` |
| `BIOAGENT_SEARCH_CONTENT_CHARS` | 沙箱 | 否 | 否 | `tencent_search_mcp.py` 与 `deepseek_search_mcp.py` 返回的摘要/正文总字符预算上限，默认 `6000` |
| `BUDGET_GUARD_DEBUG_LOG` | 沙箱 | 否 | 否 | `budget-guard` 预算事件调试日志 JSONL 路径，默认关闭 |
| `BENCH_GUARD_DEBUG_LOG` | 沙箱 | 否 | 否 | `bench-guard` 拦截与样例目录审计 JSONL 路径，默认关闭（该文件对 uid 1000 可写，权威取证须看容器 `stderr` 日志） |
| `SYNC_SUBAGENT_DEBUG_LOG` | 沙箱 | 否 | 否 | `sync-subagent` 同步等待调试日志路径，默认关闭 |
| `BIO_TOOLS_DEBUG` | 沙箱 | 否 | 否 | 非空时让 `bio_tools.py` 输出完整异常堆栈，默认关闭 |
| `TMPDIR` | 沙箱 | 否 | 否 | `bio_tools.py` 临时目录与限速锁文件目录，默认系统 `/tmp` |

---

## 3. 统一外部获取与密钥隔离推荐方案

### 3.1 方案 1（最推荐）：统一控制面 / Gateway 代理 + 短效凭证（沙箱 0 长期密钥）

**架构模式**：
```text
[腾讯云 SSM / KMS] ──(仅控制面启动物化)──▶ [控制面 API / Gateway (预发/线上 CVM 内网)]
                                               ├─ /relay/v1/*          ──▶ 上游大模型 (DEEPSEEK / TOKENHUB)
                                               ├─ /search/v1/SearchPro ──▶ 腾讯云 wsa.tencentcloudapi.com (TC3 签名)
                                               ├─ /scp/v1/mcp/:id/:name ──▶ SCP Hub (scp.intern-ai.org.cn)
                                               └─ /ext/* (可选扩展)    ──▶ NCBI / Semantic Scholar
                                                         ▲
                                       VPC 内网直连 (列入 NO_PROXY)
                                       仅带短效单箱令牌 (isr1.* / Ed25519 Ticket)
                                                         │
                                              [AGS 沙箱 (v2.4.3-bio17)]
                                              沙箱内 0 长期静态密钥
```

**关键实现要点**：
1. **统一秘钥托管**：大模型上游 Key、腾讯云元宝搜索密钥（`TENCENT_WSA_SECRET_ID/KEY` 或 `TENCENT_WSA_API_KEY`）、`SCP_HUB_API_KEY`、`NCBI_API_KEY`（以及未来可能引入的 `S2_API_KEY`）全部托管在腾讯云 SSM（预发 `innoscale-docker-pre`、线上 `innoscale-docker-online`），通过 `scripts/ssm-env.sh materialize` 仅注入控制面容器。
2. **复用现有短效令牌签发与吊销链路**：
   - 控制面 API 新增内网搜索代理路由（例如 `POST /search/v1/SearchPro`），入参/出参直接透传 `SearchPro` JSON 契约（`{Query, Mode, Cnt, Site}` → `{Response: {Pages: [...]}}`），控制面收到请求后使用自身内存中的 WSA 密钥完成 TC3 签名或 Bearer 转发，并做按 `userId`/`sandboxId` 限流与审计日志。
   - 鉴权直接复用 `apps/api/src/broker/credentials.ts` 已落地的 `issueRelayToken` / `verifyRelayToken` 机制（HMAC-SHA256 `isr1.<payload>.<sig>`，绑定 `sid`、`uid`、`exp`，仅在沙箱存活期内有效）：
     - 沙箱注入 `INNOSCALE_SEARCH_URL=http://<预发机内网IP>:8787/search/v1/SearchPro` 与 `INNOSCALE_SEARCH_API_KEY=<短效 isr1.* 令牌>`（在 `broker/config.ts` 的 `assertRuntimeEnvAllowed()` 中，仅允许由 `credentials.ts` 签发的 `isr1.*` 短效值写入 `INNOSCALE_SEARCH_API_KEY`，继续严禁静态密钥）。
   - `entrypoint.bio17.sh` 将上述两个变量隔离写入 root 只读的 `/run/innoscale-opencode/config/opencode.json` 中 `.mcp.servers.web.environment` 后立刻 `unset`，`shell` 工具子进程默认不可见；即便令牌被主动读取，也仅能访问内网受控搜索接口且随沙箱释放立即失效。
3. **全链路审计与成本可控**：控制面代理层统一记录每次搜索的 `sandboxId`、`userId`、查询延迟与配额消耗，上游密钥轮换只需更新 SSM 并滚动重启控制面，无需重建 AGS 工具模板或重启沙箱。

---

### 3.2 方案 2（过渡方案）：最小权限 CAM 子账号 + STS 临时凭证

若短期内尚未在控制面补齐 `/search/v1/SearchPro` 代理路由、需要沙箱临时直连 `wsa.tencentcloudapi.com`，**严禁**将永久 `TENCENTCLOUD_SECRET_ID/KEY` 或永久 `TENCENT_WSA_API_KEY` 写入 AGS 工具模板或环境变量，应采用 STS 临时三元组过渡：

1. **最小权限 CAM 角色**：在腾讯云 CAM 单独创建角色（如 `innoscale-wsa-search-sandbox`），仅授予一条最小策略：
   - `Action`: `wsa:SearchPro`
   - `Resource`: `*`（拒绝一切 AGS / COS / SSM / CVM / Billing / CAM 权限）
2. **控制面按沙箱签发 STS 临时凭证**：
   - 控制面在创建或恢复沙箱时，调用腾讯云 STS `AssumeRole`（`DurationSeconds <= 7200`，即有效期 **<= 2 小时**；若沙箱长于 2 小时须配合缩短 `SANDBOX_CREDENTIAL_TTL_SEC` 提前触发换箱）。
   - 将返回的临时三元组以 `TENCENT_WSA_SECRET_ID`、`TENCENT_WSA_SECRET_KEY`、`TENCENT_WSA_TOKEN` 注入单次沙箱实例（需在 `broker/config.ts` 中显式校验仅允许带 `TENCENT_WSA_TOKEN` 的临时三元组放行，**绝不**放行无 Token 的长期密钥，且绝不复用 `TENCENTCLOUD_*` 命名）。
3. **配合 `bio17` 隔离注入**：`entrypoint.bio17.sh` 会自动将 `TENCENT_WSA_*` 仅写入 root 只读 `.mcp.servers.web.environment` 并从 OpenCode 主进程与 `envd` 进程中清除。
4. **退出条件**：过渡方案存在单箱凭证最长 2 小时暴露窗口且沙箱需直连腾讯云 API 域名；控制面 `/search/v1/SearchPro` 上线后应立即切换至方案 1 并回收该 CAM 角色的沙箱直连策略。

---

### 3.3 方案对比与选型建议

| 维度 | 方案 1：控制面代理 + 短效令牌（推荐） | 方案 2：最小权限子账号 + STS 临时凭证（过渡） |
|---|---|---|
| 沙箱内是否存在上游密钥 | **0 长期密钥、0 云厂商凭据** | 仅含 `<= 2h` 且限 `wsa:SearchPro` 的 STS 临时三元组 |
| 令牌吊销能力 | 沙箱释放即失效（控制面实时校验存活态） | 无法提前撤销，须等待 STS 自然过期 |
| 限流 / 计费 / 审计 | 控制面按用户/沙箱精确限流与记账 | 仅能依赖腾讯云账号级日志，难关联单会话 |
| 密钥轮换成本 | 仅刷新 SSM + 重启控制面，沙箱无感 | 同左，但受限于 STS 最长 2 小时 TTL |
| Squid 额外放行域名 | **0 个**（搜索走 VPC 内网，列入 `NO_PROXY`） | 需额外放行 `wsa.tencentcloudapi.com` |
| 扩展到 NCBI / SCP Hub / S2 | 同一代理网关平滑扩展 | 第三方平台大多无 STS 机制，无法复用 |

---

### 3.4 Squid 出口白名单速查

预发沙箱运行在无公网路由的 VPC 子网内，出网统一经预发机 Squid 正向代理（`HTTP_PROXY`/`HTTPS_PROXY=http://<预发机内网IP>:3128`，仅允许沙箱子网源 IP、`CONNECT 443`、拒绝 `169.254.0.0/16` 元数据、关闭缓存、不解密 TLS、单响应上限 `64 MB`）。变更 `deploy/squid/allowed-domains.txt` 后执行 `docker exec innoscale-proxy squid -k reconfigure` 热加载。

#### 1) 按联网搜索模式区分的最小放行域名

| 搜索模式 | 必须放行的 Squid 域名（`allowed-domains.txt`） | `NO_PROXY` 必须包含 |
|---|---|---|
| **方案 1（推荐：控制面统一搜索代理）** | **无额外搜索域名**（仅由控制面主机出网访问 `wsa.tencentcloudapi.com`） | `127.0.0.1,localhost,::1,<预发机内网IP>` |
| **方案 2（过渡：沙箱 STS 直连 WSA）** | `wsa.tencentcloudapi.com`（若用 Bearer 调试则加 `api.wsa.cloud.tencent.com`） | `127.0.0.1,localhost,::1,<预发机内网IP>` |
| **回退模式（OpenCode 内置 `websearch`）** | 默认 `tinyfish`：`agent.tinyfish.ai`（按所选 provider 择一：`api.tavily.com` / `mcp.exa.ai` / `mcp.firecrawl.dev` / `search.parallel.ai`） | `127.0.0.1,localhost,::1,<预发机内网IP>` |

#### 2) 科研工具（`bio_tools.py` / 内置 skills）基础白名单速查

| 类别 | 建议放行域名（Squid `dstdomain` 语法，前导 `.` 含子域） |
|---|---|
| 文献与预印本检索 | `.ncbi.nlm.nih.gov`、`.europepmc.org`、`.ebi.ac.uk`、`.openalex.org`、`.crossref.org`、`.unpaywall.org`、`.semanticscholar.org`、`.biorxiv.org`、`.medrxiv.org`、`.doi.org` |
| 序列 / 结构 / 通路数据库 | `.uniprot.org`、`.ensembl.org`、`.ensemblgenomes.org`、`.rcsb.org`、`.kegg.jp`、`.genome.jp`、`.string-db.org`、`.reactome.org`、`.proteinatlas.org`、`.encodeproject.org`、`.regulomedb.org`、`.gtexportal.org`、`.opentargets.org`、`.broadinstitute.org`、`myvariant.info`、`.jaspar.elixir.no`、`.cziscience.com`、`.humancellatlas.org`、`.ucsc.edu`、`.cngb.org`、`.genomics.cn`、`.wenglab.org` |
| 专利数据源 | `.surechembl.org`、`.epo.org`、`.patentsview.org`、`.uspto.gov`、`.freepatentsonline.com`（`patents.google.com`、`patentimages.storage.googleapis.com` 视机房出口连通性选配） |
| 出版商与图表 CDN | `.elifesciences.org`、`.plos.org`、`.springer.com`、`.springernature.com`、`.els-cdn.com`、`.elsevier.com`、`.sciencedirect.com`、`.cell.com` |
| 试剂 / 载体与通用资源 | `.addgene.org`、`.snapgene.com`（`scp.intern-ai.org.cn` **无须放行**：沙箱经 VPC 内网访问 `/scp/v1` 代持端点，出网由控制面完成） |

> **安全边界提示**：不要放行 `169.254.0.0/16` 与控制面管理端口；对开放集 `webfetch` 缺域名情况通过 Squid `access.log` 中的 `TCP_DENIED` 增量审阅补录，同时保留出站体量限制与仅允许 80/443 端口的安全基线。
