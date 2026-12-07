# 数据库（MySQL）

关系型业务数据都在 **腾讯云 MySQL** 里，通过 Drizzle 访问。原来的本地 SQLite、本机 mysqld 联调路径都已退出默认流程。

工作区文件、Hugging Face 数据集缓存等不是关系型数据，仍在卷 `innoscale-data`（容器内 `/app/data`）和 `HOST_WORKSPACE_PATH` 里，备份时要一起考虑。

品牌库名/用户为 `innoscale`。Keycloak 身份库是另外的云实例，不写进应用 `DATABASE_URL`。

## 连接配置

| 变量 | 说明 |
|------|------|
| `DATABASE_URL` | 必填。业务库 `mysql://用户:密码@主机:端口/库名`。密码里有 `@`、`:`、`/`、`^`、`%` 等字符时要做 URL 编码 |
| `BILLING_DATABASE_URL` | 独立计费库。账本 / 赠送 / 预占 / 按用户 TokenHub 模型 Key（`user_model_api_keys`）。未设时应用回退业务库（仅兼容旧部署） |
| `DATABASE_POOL_SIZE` | 可选，连接池大小，默认 `10` |

`DATABASE_URL` / `BILLING_DATABASE_URL` 不是 `mysql://` 开头时，启动脚本或入口会直接报错退出。

要求 MySQL 8.0.13 及以上。业务库首个迁移会把库的默认排序规则改成 `utf8mb4_bin`；计费库 schema 由 `drizzle-billing/0000_init.sql` / `scripts/migrate-billing-instance.mjs --init` / `scripts/provision-billing-cdb.py` 建好。

## 两套业务库

| | daily（本地联调） | prod（线上） |
|------|------------------|--------------|
| 实例 | `innoscale-biz-daily`（独立） | 现有生产实例 `cdb-5s4eld9c` |
| 库名 | `innoscale` | 现网仍用 `innoclaw`；同实例已预建 `innoscale`（schema 已建），发版切换后再改 `DATABASE_URL` |
| 访问 | 公网 + 本机 IP 白名单（加白步骤见 [开发说明](./开发说明.md) §3.1） | 仅应用 CVM 内网 IP |
| 应用 env | `DATABASE_URL=ssm:DATABASE_URL`（local SSM） | 切换前以虚拟机运行态为准；切换后 publish 到 online SSM |

## 两套计费库

| | daily | prod |
|------|-------|------|
| 实例 | `innoscale-billing-daily`（`cdb-67dh49jg`） | `innoscale-billing-prod`（`cdb-7f36my6m`） |
| 规格 | 1C / 2Gi / 50Gi | **2C / 4Gi / 100Gi** |
| 库名 | `innoscale_billing` | `innoscale_billing` |
| 访问 | 公网白名单（本机联调） | **仅内网**（应用 CVM） |
| 应用 env | `BILLING_DATABASE_URL=ssm:BILLING_DATABASE_URL`（local SSM） | 同上（online SSM） |
| Schema | `billing_subjects` / `billing_accounts` / `billing_ledger` / `billing_period_grants` / `billing_reservations` / `user_model_api_keys`；历史 `user_access_keys` 可留行 | 同左（已预建） |

`user_model_api_keys` 由 `drizzle-billing/0001_user_model_api_keys.sql` 建在计费库，外键指向 `billing_subjects`。只存 TokenHub `sk-` 的密文，前端与对外 JSON 不回传明文。`user_access_keys`（平台 `isk_`）由 `drizzle-billing/0000_init.sql` 建表，本阶段不再签发、不再鉴权。

新建实例：`python scripts/provision-billing-cdb.py --env daily|prod`（只套 `drizzle-billing/0000_init.sql`）。补上 `user_model_api_keys` 用 `node scripts/migrate-billing-instance.mjs --init`，它会按文件名执行 `drizzle-billing/` 下全部 SQL。从业务库迁账本用同一脚本的 `--copy --source-writes-paused`。

身份库（Keycloak 专用）与业务库 / 计费库隔离，详见 [keycloak-local.md](keycloak-local.md)。

启动脚本会在拉起应用前调用 `scripts/assert-mysql-url.py` 校验 `DATABASE_URL` 与 `BILLING_DATABASE_URL`。

## 线上：腾讯云 MySQL

线上业务库与应用 CVM 同 VPC，默认只走内网。把连接串放进线上环境：

1. 在虚拟机的 `.env.docker.online` 写入 `DATABASE_URL=mysql://...`。
2. `scripts/ssm-env.sh publish .env.docker.online config/secrets/docker.online.env innoscale-docker-online`。
3. 提交更新后的密封文件（其中为 `DATABASE_URL=ssm:DATABASE_URL`）。

**切换到 `innoscale` 库**：确认新库 schema 与应用版本匹配 → 更新 `DATABASE_URL` → `docker-up-online` → 验证登录与业务 → 再清理旧库 `innoclaw`。

腾讯云 MySQL 自带自动备份，在控制台「备份恢复」查看。

## 本地开发

本地默认连 **云上 daily 业务库**，不启本机 mysqld，也不启 Compose MySQL 镜像。首次联调或公网 IP 变更后，须先把本机公网 IP 以 `A.B.C.D/32` 写入 daily 实例安全组入站规则（仅 `cdb-8at3x0p6` / `innoscale-biz-daily`；协议端口 `TCP:3306`）。完整步骤见 [开发说明](./开发说明.md) §3.1。

`docker-up-local`：materialize SSM → 校验 `DATABASE_URL` → 校验 Keycloak → 启动 `web`、`api` 与 gateway（可选 `opencode`）。

`docker-compose.local.yml` 里的 `mysql` 服务挂在 profile `compose-mysql` 下，仅在明确需要容器库时才启用。

宿主机单元测试默认 mock 数据库。连真实 MySQL 跑集成测试：

```bash
TEST_DATABASE_URL=mysql://user:password@host:port/innoscale_test npm test
```

- 每个测试文件会删掉并重建自己的库 `<库名>_<后缀>`，账号需要对 `<库名>_%` 有建库和删库权限。
- 库名里必须带 `test`，防止误删正式数据。
- 不设 `TEST_DATABASE_URL` 时，这些集成测试会被跳过。

## 迁移

- 表结构以 `src/lib/db/schema.ts` 为准。改完后执行 `npx drizzle-kit generate`，提交 `drizzle/` 下新生成的文件。
- 应用启动时会自动执行未执行过的迁移。多个实例同时启动时，用 MySQL 的 `GET_LOCK` 保证只有一个在跑迁移。
- 基线：`drizzle/0000_init_mysql.sql`；OIDC：`drizzle/0018_oidc_identity.sql`；沙箱管家（Broker）：`drizzle/0002_sandbox_broker.sql`；Agent 运行时会话映射：`drizzle/0003_agent_runtime_sessions.sql`。daily / prod 的 `innoscale` 库已按前两个建好 schema，`0002` 和 `0003` 由 **`api` 控制面启动时**自动执行（Compose 服务 `api`，见 [架构.md](./架构.md)）。
- `0018` 是手写迁移，之前没有快照，`drizzle-kit generate` 会把 OIDC 两张表当成新表重复生成。`drizzle/meta/0002_snapshot.json` 起已与 `schema.ts` 对齐，之后再生成就是增量。
- `agent_runtime_sessions` 的迁移在 2026-12-05 从 `0002` 改成了 `0003`：Broker 的 `0002_sandbox_broker` 先提交，两者撞号。迁移器只按时间戳判断“执行过没有”，所以一个在改名前执行过旧 `0002_agent_runtime_sessions` 的库（只可能是用 `feature/opencode-runtime` 或个人分支启动过的本地库；daily / prod 没有执行过），启动时会报 `Table 'agent_runtime_sessions' already exists`，并且不会建 Broker 的两张表。处理：本地库删库重建最省事；要保留数据，就手工执行 `drizzle/0002_sandbox_broker.sql`，再往 `__drizzle_migrations` 补两行，`hash` 和 `created_at` 取 `drizzle/meta/_journal.json` 里对应条目的 `hash` 和 `when`。
- `agent_runtime_sessions` 只由控制面 `apps/api` 读写，一个产品会话一行，`product_session_id`（Agent History 里的 `AgentSessionMeta.id`）唯一。它记这个产品会话运行在哪：`workspace_id`、`owner_user_id`（工作区所有者）、`directory`（规范化后的工作区目录）、`sandbox_id`、`runtime_pin`，以及 `opencode_session_ids`（JSON 数组，这个产品会话下创建的全部 OpenCode 会话；`opencode_session_id` 是其中第一个，可为空）。`state` 是 `pending` 或 `ready`，`l2_checkpoint_key` 留给检查点。它不是对话正文的存储，正文仍在 COS。

写表结构时注意：

- 要建索引、做主键或外键的字符串列用 `varchar`。正文和 JSON 用 `longtext`。
- `longtext` 列不能写字面量默认值，要写成 `sql\`('')\``。
- 约束和索引名最长 64 个字符；必要时用 `foreignKey({ name })` 指定短名。
- 时间列沿用字符串格式；默认值是 UTC 的 `YYYY-MM-DD HH:MM:SS`。
- 排序规则是 `utf8mb4_bin`；需要不区分大小写的模糊匹配时用 `likeIgnoreCase`。
- MySQL 不支持 `RETURNING`；插入或更新后需要整行时再查一次。唯一冲突用 `isUniqueConstraintError`。

## 把旧 SQLite 数据搬到 MySQL

只需要做一次。脚本会先迁移目标库、拒绝非空表、事务复制并核对行数。SQLite 文件只读打开。

```bash
npm ci
DATABASE_URL='mysql://...' npx tsx scripts/migrate-sqlite-to-mysql.ts --sqlite /path/to/innoscale.db --dry-run
DATABASE_URL='mysql://...' npx tsx scripts/migrate-sqlite-to-mysql.ts --sqlite /path/to/innoscale.db
```
