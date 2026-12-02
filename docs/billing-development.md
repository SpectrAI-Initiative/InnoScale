# Billing 架构与验收状态

基线 main `0e95d2f`；分支 `jinglin/billing`。同仓领域模块，MySQL 8。

```mermaid
flowchart TB
  User[用户浏览器 / API 客户端] --> Auth[Cookie 登录 / 独立 Bearer AK]
  OneID[OneID / Keycloak] --> Auth
  Auth --> Identity[用户身份与权限 userId]
  Identity --> UI[真实用量与流水 / 联系产品经理]
  Identity --> Agent[Agent 与工具循环]
  Identity --> DR[DR 请求与后台运行 / 恢复]
  UI --> Usage[GET billing/usage]
  Admin[Admin / 产品后台] --> Grants[POST billing/admin/grants]
  Grants --> Ledger[事务账本 SDK]
  Usage --> Free[上海自然月幂等赠送]
  Free --> Ledger
  Free --> Keys[自动发放每用户 AK]
  Grants --> Keys
  Keys --> KeyDB[哈希认证 / AES-GCM 密文回显]
  Agent --> Meter[模型请求计量中间件]
  DR --> Scope[AsyncLocalStorage 用户归属]
  Scope --> Meter
  Meter --> Reserve[reserve：锁账户 / 扣可用额度]
  Reserve -->|不足| Reject[402 / 流内错误]
  Reserve --> Provider[平台供应商 Key 调模型]
  Provider -->|usage| Commit[commit：token 向上折算 credit]
  Provider -->|用量不明 / 断流| Hold[保留预占 / 报错 / 人工核账]
  Commit --> Ledger
  Ledger --> DB[(accounts / ledger / period_grants / reservations)]
  Reserve --> DB
  Hold --> DB
  Keys --> KeyDB
  Cloud[COS / K8s / SSM 云资源] -.独立权限与凭证.-> Agent
```

## 数据与结算契约

- 1 credit = 20000 token；每次供应商请求 `ceil(totalTokens / 20000)`，0 token 为 0 credit。
- 默认免费赠送 5000 credit / 用户 / 上海自然月；免费窗口结束后不再赠送，不清零。
- balance 是总余额；reserved 为其中已预占部分；available = balance - reserved。
- 账户行锁串行化所有余额变动；流水幂等键按用户唯一；赠送按 user+period+type 唯一。
- 模型层每次调用独立预占，工具多步调用不能复用已消费额度；DR 后台从持久化工作区 owner 读取归属。
- 输入预占使用序列化 prompt/tools UTF-8 字节数 ×4 + 4096 的保守估价，输出上限 8192 token。
  这不是 provider 官方 tokenizer 的证明上界；验收前必须对实际启用模型校准。
  超预占 usage 会报错并保留预占，不自动产生负余额。文件输入暂明确拒绝。
- provider 无 usage、错误、取消或断流保留预占。管理员可通过 `/api/billing/admin/reconciliation` 查询并核账，POST 必须携带 reason 和真实 tokens（确认退款传 null）；尚无自动恢复任务。
- 浏览器预检查余额为 0 时返回 402；流已开始后的后续步骤不足额度只能在流中报错，不能改写已发送的 HTTP 状态。
- AK 哈希用于认证；AES-256-GCM 密文绑定 userId，用 AUTH_SECRET 派生密钥供本人回显。
  AUTH_SECRET 至少 32 字符，切换该 secret 前需要重加密 AK 的迁移方案。明文不写日志或 localStorage。

## 已实现

领域表和增量迁移；免费赠送；自动发钥；Bearer 认证；Admin 加额审计；
余额与流水接口；真实用量页面；移除假订阅支付；模型层预占和真实 usage 结算；
Agent/DR 请求作用域和后台运行作用域；启动配置默认关闭。

## 验收与限制

- 本地独立 MySQL Docker 容器：迁移、并发加额/预占、幂等结算与跨用户隔离已验证。
- 尚未在完整应用容器使用真实模型跑通 daily 演示。
- 尚未对全部 provider/输入类型及重试、取消、断流完成端到端计费验收。
- 直接引用 provider 的模型 API 已接入 user scope；通过其他服务间接调用的入口和定时任务仍需逐条端到端审计，缺少 scope 将明确失败，不放行免费调用。
- AK 轮换/撤销管理仍待补齐；人工核账入口已具备。
- 生产 migration、SSM 配置实际就绪状态未验证，未改生产 env、未运行生产脚本。

## 本地配置

`BILLING_ENFORCEMENT_ENABLED=true` 开启模型层计费。
`BILLING_FREE_GRANT_ENABLED=true`、明确带时区的 `BILLING_FREE_GRANT_UNTIL`、
`BILLING_PERIOD_FREE_CREDITS=5000` 启用赠送。启动脚本默认关闭，避免未经 daily 验收自动切换。

## 发布与回滚草案（尚不可勾选为生产就绪）

1. daily 应用容器完整演示两用户、免费赠送、真实模型扣费、零余额 402、Admin 加额。
2. 确认实际模型 tokenizer/usage 契约及流错误的预占核账操作。
3. 备份业务库；对比迁移历史；先应用新增 Billing/AK 表，不改 OIDC 表。
4. 在生产 SSM 配置源准备 Billing 项，免费截止时间由产品明确，物化后仅检查键不打印密钥。
5. 用户授权后发布；先观测 usage/预占/错误，再启用 enforcement。
6. 回滚先关闭 enforcement 和免费赠送，再恢复原应用版本；保留账本与 AK 表用于审计，禁止清表回滚。

旧 `0018_oidc_identity.sql` 未同步到旧快照；新迁移已剔除重复 OIDC DDL，
新快照包含完整 schema。`0003` 补充 AK 密文字段，两份均为本分支未发布迁移。

## 当前验证结果

- `npm run lint`：通过，25 项既有警告。
- `npm test`：732 通过，35 跳过。
- `npx tsc --noEmit`：通过。勿与 build 并发运行（Next 会重建 `.next/types`）。
- `npx drizzle-kit migrate`：在独立本地 MySQL 容器测试库通过。
- MySQL 计费集成测试 2 项通过（并发、隔离、幂等、赠送、窗口、真实 AK 认证）。
- 应用 Docker 构建阻塞：本机无 main 所需 base/deps 镜像，镜像源拉取返回 403；
  `scripts/docker-build-deps.sh` 尝试重建 base 时 Dockerfile.base 构建步骤以 255 退出。
  不能将 host Next build 通过视为完整容器验收通过。
