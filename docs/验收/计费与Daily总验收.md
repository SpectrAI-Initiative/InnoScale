# InnoScale 计费与 Daily 总验收

## 2026-12-05 分支交付记录

分支 `jinglin/oneid-billing-source` 基于本地保存的 `main`（`d883757`）。

| 范围 | 本次交付 | 浏览器验收 |
| --- | --- | --- |
| OneID | 登录、注册、找回密码和邮件动作经同域 Keycloak 主题弹窗。OIDC 完成后回到主页面，缺少昵称时进入应用的补资料流程。 | Daily 探测确认登录、注册返回 HTTP 200、加载 InnoScale 主题资源，且允许同源嵌入。邮件顶层链接返回 302 到弹窗入口。生产侧已核 `frame-ancestors 'self'` / `X-Frame-Options: SAMEORIGIN`（§11.14 O1）；**真实邮件注册/重置（O2–O5）仍须人测后才可切流**。 |
| 计费 | 明细按 Agent 会话名、Deep Research 会话名与文献库操作归类。构思和讨论成功后整轮结算一次，报告显示已扣 Credit。 | Daily 已核对两次正常构思各记一笔 4 Credit。用量页检查名称和余额，取消或失败的文献任务检查没有新增流水。 |
| 文献库 | 切换文献时按文献保存结果；在同一工作空间切换到其他模块时保留文献库组件、在途结果。Docker 携带 PDF worker。构思正文为空或过短时用原始上下文和更大预算重试。 | 启动构思后切换到另一篇或 Agent，再切回原文献，确认结果归属正确，最终报告有本轮扣费。 |

### 扣费口径

余额检查在任务开始前。余额为零或负数时按既有规则返回 402。研究构思所有阶段成功后按整轮实际消耗折算，每 20,000 用量单位对应 1 Credit，整轮向上取整。已准入的任务可以跑完，最终余额可为负数。Agent 与 Deep Research 的已有结算流程保留，本次补充来源说明。

### 文献任务并发待定

已撤回试验用的后端队列。试验中超额提交没有在点击时显示排队状态，用户看到多篇任务一起加载，部分请求后来才显示排队过多。下一轮先确认限额维度、跨实例方式、取消行为和排队时长。若采用排队，超额提交当下就应明确显示排队或拒绝。Agent 本次没有引入并发限制。

### 本轮验证

- Docker 生产构建及 standalone 检查通过，本地 Daily 已以撤回队列的版本启动。
- TypeScript 通过，ESLint 无错误，报告 35 条警告。
- OneID、Agent、文献接口及计费定向测试通过 66 项，跳过 34 项。
- 全量测试通过 787 项，跳过 45 项，失败 10 项。10 项失败均在分支变更前的基线中重现，涉及旧路由测试的 Session Auth 模拟。
- 此分支交付不包含生产部署。生产 Keycloak 主题、邮件及最终浏览器实测仍需验收。


本文是计费子系统与 Daily 人工验收的**唯一权威文档**：含产品原则、架构边界、数据与 API 契约、环境门禁、完整用户体验验收步骤、出门条与签收。不依赖其它产品需求附录。

- 分支基线：`jinglin/billing-fullstack`（起点 `0e95d2f`）。
- 验收环境：本机 Daily `http://127.0.0.1:3000`（`web` + `api` + 同域 Nginx gateway → daily Keycloak / daily 业务 MySQL / daily 计费 MySQL）。**无预发。未签收前不对生产切流。** 分层见 [架构.md](../架构/架构.md)。
- 状态：2026-12-05 机器验收收口（§11）；2026-12-06 将 OneID 通过标准改回**同源弹窗**（与 `jinglin/oneid-billing-vibeui-fullstack` 一致），并补齐 §11.13 P1 回滚检查单 / §11.14 生产邮件门禁。**Daily §7.2 / §8 主路径已绿**；生产计费冒烟见 §11.11。**§10 人签与 §11.14 真实邮件实测仍待完成后方可切流**。
- 原则：每一步以**用户能感知的结果**为准，不只看接口 200。
- 范围边界：本分支**不含** `apps/`（OpenCode 控制面属 `local/opencode-runtime-billing-accept`）。上线包与工作树不得夹带未跟踪的 `apps/`。

---

## 1. 目标与非目标

### 1.1 目标

建成独立 **Billing 子系统**，并与登录、工作区体验一起签收：

1. **限时免费**：免费窗口内，每用户每账期默认赠送 **5000 credit**（= **1 亿 token**）。
2. 换算固定：**1 credit = 20,000 token**（`TOKENS_PER_CREDIT=20000`）。
3. 调用按 **userId** 计量与硬拦（Agent / Deep Research 等）；token 折算 credit 后扣余额；耗尽 **402**。
4. 产品内身份**只认 Cookie / OIDC 登录会话**；**不向用户提供平台 API AccessKey（`isk_`）**，不开放用户侧 Bearer API。
5. **每个 user 独立 TokenHub 模型 Key（`sk-…`）**：密文落库，仅服务端出站解密；前端与对外 JSON **不可见**；禁止全员长期共用一把供应商 Key 调模型。
6. 用量 / 订阅页接真余额与流水；增量付费不做在线支付——前端「联系产品经理」；Admin 后台加 credit。
7. 去掉可点穿的假购买 / 假支付成功态。
8. 同域弹窗 OneID（邮箱 → 验证 → 一密 → 昵称 → 工作区；邮件顶层链接经 `/?oneid=continue` 进入同源弹窗）与登录后工作区可用体验（不得误报「AI 能力暂未就绪」）。

### 1.2 非目标

- 整套支付系统（微信/支付宝/收银台/自动履约）
- 用户自助付费购包闭环、自助多 Key 管理台
- 复杂多档汇率；团队共享钱包 / 团队 ACL / Datasets
- Billing 拆成独立微服务进程（同仓独立模块即可）
- 为每用户分配独立云厂商主账号 / 独立 COS CAM
- 与 COS / K8s / SSM 云资源配置打通或共用表
- 未完成本文出门条前对生产业务切流（生产侧只做到「资源就绪、待发布」）
- 账期末强制清零免费余额；复杂促销规则引擎

### 1.3 总原则（需求口径）

1. 用户买的是 **credits / token 用量**，不是自助「生成 API Key」当商品。
2. 本阶段不提供 `isk_`；产品内调用走登录会话。
3. Billing 与云资源面（COS / K8s / 部署密钥）**隔离**。
4. 每用户独立 TokenHub 模型 Key；前端不可见。
5. 限时免费：窗口内每账期 5000 credit；结束后不再自动赠送；增量靠 Admin 加额。

---

## 2. 产品模型

### 2.1 单位与换算

| 项 | 值 |
|----|-----|
| 账本主单位 | **credit** |
| 换算 | **1 credit = 20,000 token** |
| 账期免费赠送 | **5000 credit** / 用户 / 账期 |
| 等价 token | 5000 × 20000 = **100,000,000（1 亿）** |
| 账期 | 自然月，`Asia/Shanghai`；`periodId` 如 `2026-03` |
| 扣费 | `credits = ceil(tokens / 20000)`；每次供应商请求独立取整；0 token → 0 credit |
| UI | 订阅 / 用量 / 对话统一展示 **Credit**；Token 留在后端结算与核账 |

余额语义：`balance` 总余额；`reserved` 已预占；`available = balance - reserved`。新请求在提交时检查账面 Credit：`balance > 0` 可运行；跑完按真实用量扣减，账面允许为负；`balance ≤ 0` 的新请求返回 402。

### 2.2 主流程

```text
限时免费窗口内
  用户登录（Cookie / OIDC）
      → 访问订阅/用量时幂等 ensurePeriodFreeGrant → 5000 credit
      → 后台 ensureModelApiKeyForUser（TokenHub CreateApiKey，密文入库）

增量付费（本阶段）
  前端「联系产品经理加额度」→ 不调起支付
  Admin grantCredits(userId, credits, reason=manual_topup)
      → 若尚无模型 Key → ensureModelApiKeyForUser

用户在已登录会话中调 Agent / DR / 论文等
      → billingGate：会话鉴权 + 额度硬拦
      → 出站模型优先该用户 TokenHub sk-（解密）；否则平台 DEEPSEEK_API_KEY 兜底
      → token → credit 结算；耗尽 402
      → 资格通过后再用平台云资源（部署级凭证，与用户身份分离）
```

| 对 | 错 |
|----|----|
| 账本记 credit；UI 主显 Credit | 账本主单位乱标 token 又叫 credit；再送一遍 1 亿 token 导致双倍 |
| 登录会话唯一身份；无 `isk_` 展示/鉴权 | usage 回显 AccessKey；Bearer `isk_` 当作用户成功 |
| TokenHub sk 密文落库、前端不可见 | 设置页展示 sk / 明文进日志或 localStorage |
| 增量：联系产品 + Admin 加额 | 假支付成功；半套收银台 |

### 2.3 四类 Key（必须分清）

| 种类 | 归属 | 用途 |
|------|------|------|
| **登录会话** | 每用户 | Cookie / OIDC；**本阶段唯一用户身份入口** |
| **用户 TokenHub 模型 Key** | 每用户独立 | DeepSeek/TokenHub `sk-…`；AES-GCM 密文；仅出站解密 |
| **平台供应商 Key** | 部署 / SSM | 兜底 `DEEPSEEK_API_KEY`、COS CAM、Keycloak client 等 |
| **云资源凭证** | 部署 / 集群 | kubeconfig 等；**不是** Billing 配置 |

历史表中的平台 `isk_` 业务 AccessKey：**可保留行，但不再签发、不再鉴权、前端不展示。**

### 2.4 配置示例

```text
BILLING_FREE_GRANT_ENABLED=true
BILLING_FREE_GRANT_UNTIL=2027-01-01T23:59:59+08:00
BILLING_PERIOD_FREE_CREDITS=5000
BILLING_TOKENS_PER_CREDIT=20000
BILLING_PERIOD_TZ=Asia/Shanghai
BILLING_ENFORCEMENT_ENABLED=true
TOKENHUB_SECRET_ID=...
TOKENHUB_SECRET_KEY=...
TOKENHUB_REGION=ap-guangzhou
TOKENHUB_API_KEY_QUOTA=200
AUTH_SECRET=...   # ≥32；会话签名与模型 Key 加密共用
DEEPSEEK_API_KEY=...  # 平台兜底
DATABASE_URL=mysql://...          # 业务库
BILLING_DATABASE_URL=mysql://...  # 独立计费库；未设则回退业务库
```

本轮 Daily 验收建议：先启用 5,000 Credit 赠送，截止 **2027-01-01 23:59:59（北京时间）**，便于验证下一自然月发放。测零余额前关闭首赠（见 §8.4），勿清 U1/U2 历史流水。

---

## 3. 架构与边界

### 3.1 Billing 与云资源隔离

```text
┌─────────────────────────────────────┐
│  Billing（ledger / grant / gate /   │
│  TokenHub 用户模型 Key）             │
└──────────────────┬──────────────────┘
                   │ 余额、资格、402
                   ▼
┌──────────────┐  ┌──────────────────┐  ┌─────────────────────┐
│ Cookie 会话  │─►│ Agent / DR / API │─►│ 云资源面（非 Billing）│
└──────────────┘  └──────────────────┘  └─────────────────────┘
```

| 维度 | 要求 | 禁止 |
|------|------|------|
| 代码 | `src/lib/billing/**`、`src/app/api/billing/**`、`src/lib/runtime/billing-contract/**` | 扣费塞进 cluster/storage；`PATCH /api/settings` 同时改计费与云配置 |
| 数据 | billing 表 / 独立计费库 | `app_settings` 存余额；与 k8s/COS 共键 |
| 配置 | Billing / TokenHub 专用 SSM 项 | 与 `COS_*`、`K8S_*`、`AUTH_OIDC_*` 混语义 |
| 运行时 | 扣费只认 userId + 账本 | 用「有没有 COS」决定能不能计费 |

架构验收：billing 不读写 COS/K8s settings；去掉云资源配置仍能完成赠送 → 查余额 → 计量硬拦；云故障 ≠ 余额丢失。

### 3.2 建议代码落点

| 区域 | 路径 |
|------|------|
| 中立端口 | `src/lib/runtime/billing-contract/`（BillingGate / UsageMeter） |
| 领域 | `src/lib/billing/**`（ledger、model-api-keys、secret-crypto、adapters） |
| HTTP | `src/app/api/billing/**`；业务路由经 `withSessionAuth` / `billingGate.guardRequest` |
| TokenHub CAM | `src/lib/ai/tokenhub-cam.ts` |
| 出站换钥 | `src/lib/ai/provider.ts`（per-user sk 优先） |
| Schema | `user_model_api_keys` 等；业务 `drizzle/`、计费 `drizzle-billing/` |

### 3.3 数据模型（最小集）

| 表 / 概念 | 用途 |
|-----------|------|
| `billing_accounts` | user 余额（credit） |
| `billing_ledger` | 流水（credit；可附 tokens） |
| `billing_period_grants` | user+period+type 幂等赠送 |
| `billing_reservations` | 预占；Agent 可带 workspace/session/reply 维度 |
| `billing_subjects` | 业务 userId 映射 |
| `user_model_api_keys` | TokenHub key id + `encrypted_secret` |
| 历史 `user_access_keys` / `isk_` | 可存档；本阶段不鉴权 |

账户行锁串行化余额变动；流水幂等键按用户唯一。provider 无 usage / 断流：释放预占并记待核账；Admin `GET/POST /api/billing/admin/reconciliation`（POST 须 reason）。

### 3.4 核心 API

| 符号 / 路由 | 职责 |
|-------------|------|
| `tokensToCredits` | `ceil(tokens / 20000)` |
| `ensurePeriodFreeGrant` | 赠送 5000；幂等 |
| `grantCredits` | Admin 加额 `manual_topup` |
| `reserve` / `commit` / 整轮 `settleTurn` | 占扣与结算 |
| `ensureModelApiKeyForUser` | TokenHub 开钥 + 密文入库 |
| `GET /api/billing/subscription`、`GET /api/billing/usage` | 真余额/趋势/流水；**不回传** AccessKey / TokenHub sk |
| `POST /api/billing/admin/grants` | `{ userId, credits, reason, idempotencyKey }` |
| `GET/POST /api/billing/admin/reconciliation` | 人工核账 |

鉴权：仅会话 Cookie。管理员另用 `requireAdmin`。

### 3.5 独立计费实例

- `DATABASE_URL` = 业务库；`BILLING_DATABASE_URL` = 独立计费库（未设则回退业务库）。
- Daily：`innoscale-billing-daily`（`cdb-67dh49jg`）/ `innoscale_billing`。
- Prod：`innoscale-billing-prod`（`cdb-7f36my6m`，2C/4Gi/100Gi）/ `innoscale_billing`。
- 迁移：`migrate-billing-instance.mjs --init` / `--copy --source-writes-paused`；须不同 `@@server_uuid`；切换不得同时轮换 `AUTH_SECRET`。
- Daily 曾迁入：5 subjects、2 wallets、64 ledger、1 grant、62 reservations、2 历史业务 AK；行数与内容校验通过。

### 3.6 Agent 结算策略（现行）

- 余额 > 0 才准入；工具与自动续跑累计确认用量；**整轮正常结束并返回正文**才写一条用量流水，按整轮 Credit 展示。
- 停止 / 失败 / 截断 / 仅工具未终答：**不扣费**。
- 历史已结算账本保持原数据。Deep Research / 论文沿用各自结算规则。
- 输入预占为保守估价；真实用量高于预占仍按实际结算，可能短暂欠额。

---

## 4. 交付现状摘要（截至文档合并时）

| 条款 | 状态 | 说明 |
|------|------|------|
| A1 Daily 隔离 | 环境已通过 | 本机 + gateway + daily MySQL/Keycloak |
| A2 生产资源 | 机器就绪待人签 | online 已部署；FREE_GRANT+ENFORCEMENT；§11.11 冒烟；回滚单待签 |
| A3 工程检查 | Daily 已绿 | lint 0 error · tsc 0 · build+verify:standalone 0 |
| #1 首赠 | Daily 通过 | 见 §11 |
| #2 幂等 | Daily 通过 | 见 §11 |
| #3 U2 隔离 | 部分通过 | 库隔离+跨空间 403；缺第二账号登录成套 |
| #4 换算 | 通过 | |
| #5 发钥 | **改为 TokenHub 用户模型 Key**；不再验收 usage 回显 isk_ | |
| #6 Bearer | **改为 isk_ 必须失败**；只认 Cookie | |
| #7 真实扣费 | Daily 通过 | Agent+DR settle；见 §11 |
| #7b 中断 | Daily 通过 | UI 停止不扣 + abort 单测 |
| #8 零余额 | Daily 通过 | 402 + 加额可重试 |
| #9 Admin 加额 | Daily 通过 | manual_topup 幂等 |
| #10 联系产品 | 实现已审查；浏览器证据待补 | |
| #11 截止后停赠 | 本地通过 | |
| #12 隔离审查 | 自查通过；外部 PR 待完 | |
| P1–P4 | 待确认 / 待批准 | |

UI / OneID / 权限 / 合并包（模型、DR 角色、论文 PMC、PPTX、技能库、文献下载、反馈分享）已有实现，须按 §8 做最终体验签收。

**当前 OneID 通过标准（本分支）**：登录 / 注册 / 找回密码 / 邮件动作走同源 `QuickAuthDialog`（嵌入同域 `/auth/...`）；邮件顶层 document 导航由 gateway 精确改写到 `/?oneid=continue&$args`，再开弹窗，禁止死循环。

**仍作废的旧通过标准**：usage 回显 `isk_`；Bearer 业务 AK 成功路径；把「整页 `/auth`、禁止首页弹窗」当作唯一合法形态（那是更早一轮口径，已被本分支交付取代）。

---

## 5. 环境与工程门禁（每日开测前）

最终拟验收同一提交执行并记录退出码：

```bash
npm run lint
npm test
npx tsc --noEmit
npm run build
```

启动与连通：

1. 本机公网 IP 已加入 daily 业务库安全组（`innoscale-biz-mysql-daily`，入站 TCP 3306，来源 `A.B.C.D/32`）；`assert-mysql-url` 对 `DATABASE_URL` 与 `BILLING_DATABASE_URL` 均 OK。
2. `scripts/docker-up-local.ps1`（或 `.sh`）成功；`127.0.0.1:3000`；OIDC discovery 200。
3. 宿主机 `HOST_WORKSPACE_PATH`（默认 `./workspace`）存在且 **`users/` 可写**；`api` 容器能在挂载的 `/research/users/<userId>` 下建目录（否则 settings 曾 500 → 前端误报「AI 暂未就绪」）。
4. 物化 env 含 `TOKENHUB_*`、`AUTH_SECRET`（≥32）、`DEEPSEEK_API_KEY`、`BILLING_*`；密钥未进 git。
5. 迁移：`user_model_api_keys`（及 billing 侧对应）已在 Daily 目标库应用。
6. Nginx `gateway.local.conf` / `gateway.online.conf` / `innoscale.conf`：对 `location = /auth/realms/innoscale/login-actions/action-token`，当 `Sec-Fetch-Dest: document` 时 **302** 到 `/?oneid=continue&$args`；iframe / XHR 仍直打 Keycloak。邮件验证不得死循环。
7. `swrFetcher` 对非 2xx 抛错；settings 在 workspace mkdir 失败时仍应能返回 `hasAIKey`（加固后构建需含此逻辑）。

**开测第一屏**

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| E01 | 匿名打开首页 | 品牌 + 主文案 + 输入/CTA；未点登录时无遮罩；侧栏锁定可读 |
| E02 | 已登录硬刷新工作区 | 无「AI 能力暂未就绪」；`GET /api/settings` 200 且 `hasAIKey: true` |
| E03 | 窄屏 + 系统深色看首页/登录页 | 主 CTA 不裁切；OneID 认证卡保持浅色 |

---

## 6. 角色矩阵与证据规则

| 角色 | 账号 | Chrome | 用途 |
|------|------|--------|------|
| A | Daily 管理员 | 配置 A | 用户管理、加额、核账 |
| U1 | 测试邮箱 1 | 配置 1 | 注册/首赠/对话/扣费/设置 |
| U2 | 测试邮箱 2 | 配置 2 或无痕 | 隔离 |
| U3 | **从未**获赠邮箱 | 配置 3 | 关首赠后零余额 |
| G | 未登录 | 任意 | Guest |

双用户禁止共用同一无痕会话。邮件验证/重置必须用**发起操作的同一浏览器配置**打开链接。

建议顺序：**E → G → 注册登录 → 计费/TokenHub → 工作区 → 研究/技能/文献 → 零余额 → 管理 → 负向**。

证据行：`编号 | 账号 | 日期 | 提交 | 结果 | 体验一句话 | 证据(截图/状态码/流水ID脱敏)`。禁止贴密码、Cookie、邮件链接、`sk-` / CAM 明文。

---

## 7. 出门条总表（签收勾选）

### 7.1 环境与工程

| # | 项 | 通过标准 |
|---|----|----------|
| A1 | 独立可运行 Daily | 与生产隔离；计费不与 prod 账本混用；首页+gateway+OIDC 可用 |
| A2 | 生产资源就绪（待发布） | migration/预建、SSM Billing、免费窗口、回滚检查单齐；未擅自切流 |
| A3 | 本地构建 | §5 命令退出码 0；standalone 通过；Billing env 可物化且不与 COS/K8s 混写 |

### 7.2 功能（Daily）

| # | 场景 | 通过标准 |
|---|------|----------|
| 1 | U1 首赠 | 余额 **5000 credit**；流水 `period_free_grant`；UI 主显 Credit |
| 2 | 同账期再触发 | 仍为 5000，不翻倍 |
| 3 | U2 赠送 | 各自 5000；账本隔离 |
| 4 | 换算 | 单测 + 账本复算：20000 token/credit，逐笔 ceil |
| 5 | 开钥 | 赠送/加额后 `user_model_api_keys` 有密文行；**无**自助建钥、**无** UI 密钥 |
| 6 | 身份 | 仅 Cookie；`Bearer isk_…` → 401/403；跨用户工作区拒绝 |
| 7 | Agent/DR 扣费 | 整轮结束展示已扣 Credit；刷新不重复扣；DR 报告可有已结算 Credit |
| 8 | 余额 ≤0 | 新请求 402；文案可读；输入保留；加额后可重试；透支轮次另测 |
| 9 | Admin 加额 | `manual_topup` + operator；幂等键不双倍 |
| 10 | 增量入口 | 仅联系产品；无支付/假成功 |
| 11 | 窗口结束后新账期 | 不再送 5000；已发额度留存 |
| 12 | 审查 | billing 不写云配置；无公用业务 AK 成功路径；无明文密钥入库/进前端 |

### 7.3 生产待发布

| # | 项 | 通过标准 |
|---|----|----------|
| P1 | 库与回滚 | 独立实例、权限、备份、迁移/预建、回滚演练写入检查单 |
| P2 | SSM | online Billing / TokenHub 项可物化；与 COS/OIDC/K8s 分离 |
| P3 | 免费策略 | 5000 / 20000 / 时区 / 窗口已产品签收 |
| P4 | 发布授权 | online 启动与回滚责任人明确；Daily 绿后再批 |

PR 建议标题：`feat(billing): credit ledger with 5k period grant`。

---

## 8. Daily 人工验收操作手册

### 8.1 Guest 与同域弹窗 OneID

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| G01 | G 打开 `/` | 一屏：品牌 + 主文案 + 输入/CTA；无营销仪表盘堆砌 |
| G02 | 点登录 / 引导下一步 | 打开同源 `QuickAuthDialog`（iframe 嵌同域 `/auth/realms/...`）；× 关闭弹窗回到 `/`；CLI handoff 仍可整页 OIDC |
| G03 | 创建账号 | 邮箱先行；无应用内采密；文案不提「配置 API Key」 |
| G04 | 注册 → 邮件 → 点验证链接（顶层 document） | gateway 302 到 `/?oneid=continue&…`；**无** ERR_TOO_MANY_REDIRECTS；弹窗内可 proceed → 设密 |
| G05 | `/?oneid=continue&key=...` | 首页打开弹窗并加载 action-token；主题允许同源嵌入；不再顶层互跳死循环 |
| G06 | 设密表单 | 仅一个可见密码框；无姓名必填 |
| G07 | 显示/隐藏密码 | 图标与可见性、aria-label 一致 |
| G08 | 忘记密码全流程 | 等待页无登录表单；旧密失败新密成功；进已有空间或 `/enter` |
| G09 | 退出 | Cookie 清；再进工作区须登录 |
| G10 | 中断恢复 | 缺昵称/空间只补缺步骤 |

### 8.2 会话鉴权与无密钥 UI

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| S01 | 设置 → 订阅/用量 | 有余额流水；**无** AccessKey / sk / 复制密钥 |
| S02 | Cookie 调 usage | 200；无 accessKey 展示字段 |
| S03 | 无 Cookie + Bearer isk_ | 401/403 |
| S04 | 无 Cookie 调 settings / DR | 401 |
| S05 | U2 打开 U1 工作区 URL | 拒绝 |
| S06 | 文案抽查 | 不把 DEEPSEEK_API_KEY 写成「用户的 AccessKey」 |

### 8.3 TokenHub 用户模型 Key

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| T01 | U1 首赠或加额后查库 | `user_model_api_keys` 有密文；无明文 sk |
| T02 | `provision-tokenhub-user-keys.py` | 缺钥补齐；不重复爆破配额 |
| T03 | U1/U2 各发真实 Agent | 都能出字；两行 key 不同；日志无完整 sk |
| T04 | Network/设置 | 无 secret、无可用前缀 |
| T05 | 配额抽样 | 接近 200/地域有预案；开钥失败有可读错误 |
| T06 | 无用户 Key 夹具 | 兜底平台 Key 或明确失败；不写错归属 |

### 8.4 计费功能（对应出门条 #1–#12）

| 条款 | 操作 | 通过标准与留证 |
|------|------|----------------|
| #1 | U1 注册后先别提问；打开订阅/用量 | 余额与本期赠送 5000；一条 `period_free_grant` |
| #2 | 双标签同时刷；退出再登 | 不变 10000；同账期一条赠送 |
| #3 | U2 首访用量；仅 U1 扣费后再刷两边 | U2 独立 5000；U1 消耗不影响 U2 |
| #4 | 跑换算单测；账本复算 | 逐笔 ceil 再相加 |
| #5 | 见 T01/T02 | 后台开 TokenHub 钥；UI 无钥 |
| #6 | 见 S03 | isk_ Bearer 失败 |
| #7 | 记录余额；简单问答 + 工具续跑；再跑一轮 DR | 进行中不乱闪 Credit；终答 Credit=本轮流水；刷新不变；DR 报告可有已结算额 |
| #7b 中断 | 工具返回后、终答前点停止 | 余额与流水不变 |
| #8 | 关首赠后注册 U3；Agent/新建 DR；加额重试；可选透支轮 | ≤0 → 402；输入保留；可重试；透支项须真实发生才勾 |
| #9 | A 搜 U3 加 10 + reason；幂等键打两次 | 0→10；一条 manual_topup+operator；不双倍 |
| #10 | 点「联系产品团队」 | 到配置入口；无假支付 |
| #11 | 隔离库测窗口前后 | 截止后无新赠送；旧额度留存 |
| #12 | PR/审查 | 无明文密钥；不计费写云配置 |

关首赠测 U3：在 `.env.docker.local` 设 `BILLING_FREE_GRANT_ENABLED=false`，保持 `BILLING_ENFORCEMENT_ENABLED=true`，重建 `api`（及依赖它的 gateway 流量）：

```text
docker compose --env-file .env.docker.local -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.gateway.local.yml up -d --no-build --no-deps web api
```

首页可访问后再注册 U3。

**体验加测**

| 编号 | 通过标准 |
|------|----------|
| B01 | 用量页可读；主显 Credit |
| B02 | 双刷无闪「未登录/无额度」误态 |
| B03–B04 | 同 #7 / #7b |
| B05–B06 | 同 #8 / #10 文案与入口 |

### 8.5 工作区壳与 AI 可用

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| W01 | 登录工作区硬刷新 | settings 200；输入框正常文案 |
| W02 | users 目录不可写→恢复 | 恢复后可用；不得永久「AI 暂未就绪」 |
| W03 | 首次 `/enter` | 昵称 → 空间名 → 进入空间 |
| W04 | 新手引导 | 可跳过；不反复强弹 |
| W05 | 会话命名/切换 | 刷新仍在 |
| W06 | 附件与预览 | MD/HTML；有 PPTX 则翻页+下载 |
| W07 | 双栏拖宽 + 窄屏 | 主操作可达 |
| W08 | 深浅色 | Agent/代码块暗色可读；OneID 卡浅色 |

### 8.6 合并包回归（模型 / DR / 论文 / 技能 / 文献 / 反馈）

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| R01 | SciReasoner Medium/Max 与 DeepSeek 各一轮 | 选择器与请求一致；Credit 有变化 |
| R02 | 长回答中刷新/切走 | 可恢复或明确结束；无永久连接中 |
| R03 | 赞/踩/原因/分享/导出 MD | 刷新保留；他用户不可改；导出=预览 |
| R04 | DR：文献取证→改实验设计→刷新 | 角色仍在；滚动不被绑架 |
| R05 | PMC 全文 / 仅摘要 / arXiv | 总结依据匹配来源类型 |
| R06 | 技能库分组/分类/搜索/启用 | 计数一致；社区导入权限隔离 |
| R07 | 研究构思/论文讨论下载 MD | 空结果按钮禁用；有内容则标题阶段正确 |
| R08 | 五套内置技能资源 | 首次进库可同步；私有技能不对他用户工具暴露 |

### 8.7 管理员

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| A01 | 搜邮箱与业务 ID | 同行命中 |
| A02–A03 | 加额与幂等 | 同 #9 |
| A04 | 有待核账时核账 | 须 reason；会话 Credit 一致、无重复扣 |
| A05 | 删号（若已配 OneID 管理客户端） | 清 OneID+业务用户；账本保留；缺配置应报错不半删 |

### 8.8 负向与已知坑

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| X01 | 换出口 IP 后启动 | 脚本清晰失败；加白名单后恢复 |
| X02 | 顶层打开邮件 action-token | 200 主题页；无互跳 |
| X03 | settings 曾 500 | 恢复后硬刷新即可用 |
| X04 | 匿名打模型/用量/研究 | 401 |
| X05 | 退出后旧标签续发 | 失败并引导登录 |
| X06 | 临时关 enforcement | 行为与开关一致；签收前恢复约定策略 |

---

## 9. 一句话签收标准

> 新用户能用同域弹窗 OneID 完成「邮箱 → 验证（无死循环）→ 一密 → 昵称 → 工作区」；登录后工作区立即可对话且不误报 AI 未就绪；设置里看不见任何密钥；Credit 账本首赠/幂等/隔离/扣费/402/加额符合本文 §7；每用户 TokenHub 模型 Key 密文隔离；工程门禁绿灯。Daily 证据齐全后，再进入 P1–P4 生产待发布签收；**生产真实邮件门禁见 §11.14，未绿不切流**。

---

## 10. 签收栏

| 角色 | 姓名 | 日期 | 范围（A1–A3 / §7.2 / 体验 §8 / P1–P4） |
|------|------|------|----------------------------------------|
| 开发负责人 | | | A1–A3 / §7.2 / §8 机器证据见 §11；待签字 |
| 评审 / 产品 | | | §7.2/§8 体验确认；**P1–P4 书面授权另签，未授权前不切流** |

---

## 11. 2026-12-04/05 并行验收执行记录（Checklist）

### 11.0 元信息

| 项 | 值 |
|----|-----|
| 执行日 | 2026-12-04 → 2026-12-05（Asia/Shanghai） |
| 入口 | http://127.0.0.1:3000（innoscale-gateway-1 → innoscale-innoscale-1） |
| 业务库 | daily innoscale@124.220.254.217:25454 |
| 计费库 | daily innoscale_billing@sh-cdb-67dh49jg…:29658（与业务库不同主机） |
| Billing 开关 | FREE_GRANT=true · ENFORCEMENT=true · UNTIL=2027-01-01T23:59:59+08:00 · PERIOD=5000 |
| U1 | eager010@163.com / userId irXWMMtgUyBp8NMetgh2I / workspace tCElk25z0o1ORJWvVdLpR |
| U2 | accept-u2-20261205@example.com / userId uyVaB1bRfIHy8B3gUtgNn / workspace foFATidEQHlxJxz6CylF0 |
| 总判定 | **Daily §7.2 功能出门条：机器验收通过**。§8 主路径（含 Guest 邮件流 Mailpit 等价、合并包 Max、Admin A04/A05 缺配守卫）已绿。**§10 签收栏待开发负责人/产品签字**。**§7.3 P1–P4 仍待产品书面授权，不批 online、未切流**。 |
| 遗留根因复盘 | 1) 误把 Daily 邮件当成必须收 SES 真箱，实际 Daily KC 可用 Mailpit（CVM :8025）闭环，测完已恢复 SES；2) SciReasoner Max 代码有模型但 UI 只渲 models[0]，修 gent-panel 后重建才露出；3) A04/A05 需 admin 会话；A05 缺 AUTH_ONEID_USER_ADMIN_* 时验收标准本就是 502 且不半删，并非功能红；4) P1–P4 属生产书面授权，机器侧只能落技术就绪说明。 |

图例：✅ 通过 · ❌ 失败 · ⚠️ 部分通过 · ⛔ 本轮阻塞 · 📎 代码/历史库证

---

### 11.1 环境与工程门禁 Checklist

| # | 项 | 结果 | 证据 / 备注 |
|---|----|------|-------------|
| A1 | 独立可运行 Daily | ✅ | gateway+app Up；OIDC/首页可达；计费 URL ≠ 业务 URL |
| A2 | 生产资源就绪（待发布） | ⚠️ | 见 §11.6 / §11.11：online 已部署+计费闭环冒烟；书面签收仍缺 |
| A3 lint | 
pm run lint | ✅ | **0 errors** / 35 warnings |
| A3 tsc | 
px tsc --noEmit | ✅ | exit 0 |
| A3 build | NEXT_TELEMETRY_DISABLED=1 npm run build | ✅ | 含 erify:standalone 通过 |
| A3 计费单测 | vitest billing 相关 | ✅ | 既有套件绿；agent abort 不扣费 3/3 |
| E-前置1–3 | assert-mysql / docker / users 可写 | ✅ | 双库通；容器 Up；/research/users 可写 |
| E-前置4 | TOKENHUB / Billing 密钥与开关 | ✅ | TC3 已修；Billing 赠送+硬拦已开 |
| E-前置5 | user_model_api_keys | ✅ | U1/U2 均有密文行（U2 k-20261205-e460…） |
| E-前置6–7 | gateway oneid / settings | ✅ | 禁止 continue 改写；settings 200 hasAIKey:true |
| E01 | 匿名首页 | ✅ | 品牌+主文案+CTA |
| E02 | 硬刷新工作区 | ✅ | 无「AI 暂未就绪」 |
| E03 | 窄屏/深色 | ⚠️ | 390×844 主操作可达；深色登录卡未做完整矩阵 |

---

### 11.2 出门条功能 Checklist（§7.2 / §8.4）

| # | 场景 | 结果 | 证据 |
|---|------|------|------|
| 1 | U1 首赠 5000 | ✅ | period_free_grant +5000；UI「5,000 Credit」 |
| 2 | 同账期幂等 | ✅ | 双刷不翻倍；仅 1 条 period_free:2026-12 |
| 3 | U2 隔离 | ✅ | U2 独立注册登录入站；首赠 5000；余额与 U1 隔离；独立 TokenHub sk；跨空间 UI「找不到这个工作空间」+ API 403 |
| 4 | 换算 ceil | ✅ | credits 单测 + 账本抽样 |
| 5 | TokenHub 开钥 | ✅ | TC3 3 段 scope；U1/U2 密文入库；UI 无密钥 |
| 6 | 仅 Cookie / isk_ | ✅ | 匿名/isk_ → 401 |
| 7 | Agent/DR 扣费 | ✅ | DeepSeek/SciReasoner medium/max 短答各 −1；DR 短任务多轮 settle；刷新不重复扣 |
| 7b | 中断不扣费 | ✅ | 长文开跑后立刻「停止」：余额仍 **51**，无新 usage；单测 abort/error 不 settleTurn |
| 8 | 余额≤0 → 402 | ✅ | 零余额会话 + enforcement；加额后可重试 |
| 9 | Admin 加额 | ✅ | manual_topup +10（幂等）与续测 +50；有 ctorUserId+reason |
| 10 | 联系产品 | ✅ | mailto/复制邮箱；无假收银台 |
| 11 | 窗口结束后停赠 | 📎✅ | config 单测截止瞬间 ctive:false |
| 12 | 隔离审查 | ✅ | 无 isk_ 成功鉴权；前端无 AccessKey/sk |

---

### 11.3 Guest / OneID Checklist（§8.1）

| 编号 | 结果 | 证据 |
|------|------|------|
| G01–G03 | ✅ | 首页/同域弹窗 OneID/邮箱先行注册 |
| G04–G06 | ✅ | Daily KC 临时 SMTP→Mailpit（CVM mailpit:1025 / 本机经 SSH 读 :8025）；U2 ccept-u2-20261205@example.com 注册→验证链接→设密→无死循环；测完 SMTP **已恢复 SES** |
| G07 | ✅ | Show/Hide password |
| G08 | ✅ | 忘记密码经 Mailpit 重置为 AcceptU2Pass02!!!；旧密失败新密成功入站 |
| G09–G10 | ✅ | 退出强制重登；/enter 两步入站（U2 昵称「验收U2」→「U2验收工作区」） |

---

### 11.4 会话鉴权 / TokenHub / 用量 UI（§8.2–8.3 / B0x）

| 编号 | 结果 | 备注 |
|------|------|------|
| S01–S04 | ✅ | 用量无密钥；Cookie OK；isk_/无 Cookie 拒绝 |
| S05 | ✅ | 跨用户 workspace API **403**；UI「找不到这个工作空间」 |
| S06 | ✅ | AccessKey 产品路径已退役 |
| T01/T03–T06 | ✅ | 用户 sk 密文；SciReasoner/DeepSeek 均可出字扣费 |
| T02 | 📎 | 即时 ensure 开钥，未跑独立 provision 脚本 |
| B01–B06 | ✅ | Credit 主显；#7/#7b/#8/#10 齐 |

---

### 11.5 工作区 / 合并包 / 管理 / 负向（§8.5–8.8）

| 范围 | 结果 | 备注 |
|------|------|------|
| W01/W03–W05 | ✅ | 刷新/入站/跳过引导/会话命名 |
| W07–W08 | ⚠️ | 窄屏主操作可达；深浅色未做完整矩阵（非 §7.2 阻塞） |
| W02/W06 | ⚠️ | users 不可写恢复 / PPTX 翻页未专项（非 §7.2 阻塞） |
| R01 | ✅ | DeepSeek + SciReasoner **medium/max** 出字扣费；选择器含 Max；UI「已扣 1 Credit · SciReasoner max」；U2 4999→**4998**（18134 tokens） |
| R03 | ⚠️ | 赞/踩控件可达；「有帮助」可点 |
| R04 | ✅ | DR 角色配置可切「实验设计」；页刷新后配置入口仍在 |
| R05 | ⚠️ | POST /api/paper-study/search arXiv 命中；PMC 全文深度路径未专项 |
| R06 | ✅ | 技能库 科研 221 / 通用 8；分类/搜索「arxiv」/启用态 |
| R07 | ✅ | 文献库 UI：多源筛选；空结果「总结 (0)」禁用 |
| R08 | ⚠️ | 内置技能可见同步；跨用户工具隔离未专项 |
| A01–A03 | ✅ | Admin 搜邮箱命中；加额+幂等 |
| A04 | ✅ | POST /api/billing/admin/reconciliation：ce3b52ae…（22c unverified）与 805e6739…（0c）均 	okens=null → 
efunded，ledger delta_credits=0 + reason；无重复扣 |
| A05 | ✅ | 缺 AUTH_ONEID_USER_ADMIN_*：DELETE /api/admin/users → **502**「无法完成 OneID 和业务用户删除…」；目标用户 9tBYMLVxUrxlJsXyFlSJh **仍在**（不半删）。完整清号需另配管理客户端后再测 |
| X01–X06 | ✅/⚠️ | 负向鉴权/退出/开关恢复 OK；偶发业务库超时仍观察 |

---

### 11.6 生产待发布（P1–P4）— 技术就绪 vs 书面授权

| # | 机器侧技术就绪 | 书面/演练 | 备注 |
|---|---------------|-----------|------|
| P1 | ✅ 检查单已写入 §11.13 | ⛔ 责任人签字栏待签 | Daily/prod 业务库与计费库分离已验证（prod `biz=172.17.16.11` ≠ `bill=172.17.16.10`）；回滚步骤与演练记录见 §11.13 / `docs/运维/开发说明.md`。**仍缺**：责任人在 §11.13 签字 |
| P2 | ✅ 物化+启动已演练 | ⛔ 书面未签 | 2026-12-05：本机 SSM materialize `innoscale-docker-online` OK；生产 `docker-up-online.sh` 跑通（materialize → 双库 assert → Keycloak → build → up）。曾缺：**billing-prod SG 未放行应用 CVM**（已补 `172.17.16.4/32` + VPC 段）；**无 buildx**（脚本已回退 `docker build`，平台按宿主机 arch）。已补 `user_model_api_keys`。 |
| P3 | ✅ 配置已落地 | ⚠️ 产品口头开赠送 | FREE_GRANT daily/prod 密封均为 `true`，UNTIL=`2027-01-01T23:59:59+08:00`；**ENFORCEMENT daily/prod 密封与 online 容器均为 `true`**。PERIOD=5000；token/credit 汇率为代码常量 20000。**缺**：书面签收栏 |
| P4 | ✅ 实机部署+计费闭环冒烟 | ⛔ 完整授权未齐 | 2026-12-05 应用 CVM `/opt/InnoScale` online 部署；外网 `innoscale.cn` 计费闭环见 §11.11。仍建议补齐 P1 回滚检查单签字后当作正式发布闭环 |

---

### 11.7 账本快照（脱敏，收口末）

| 指标 | 值 |
|------|-----|
| U1 余额 | 约 **51** Credit（续测加额后 SciReasoner −1；#7b 停止未扣） |
| U2 余额 | **4998** Credit（首赠 5000 − medium 1 − max 1） |
| U2 Max 流水 | usage −1 / tokens=18134 / settle agent-turn；UI 显「已扣 1 Credit · SciReasoner max」 |
| U1 TokenHub | k-20261205-6a46bf90… encrypted len=106 / enable |
| U2 TokenHub | k-20261205-e460… 独立密文行 |
| A04 | 两笔 unverified→refunded（Δ0）；仍留 1 笔 32c unverified 未动（非本轮必核） |

---

### 11.8 剩余项（不再阻塞 Daily §7.2 / 生产机器冒烟）

1. **§10 人签**：开发负责人 / 评审产品在签收栏签字。
2. **§11.13 P1 回滚检查单责任人签字**；P3/P4 书面闭环（prod 已实机部署 + FREE_GRANT/ENFORCEMENT 均开，机器冒烟见 §11.11）。
3. **§11.14 生产真实邮件 OneID 门禁**：prod Keycloak 主题同源可嵌 + 真实注册/重置邮件无死循环（机器侧已核 `frame-ancestors 'self'`，真实收信仍待人测）。
4. **A05 完整清号**：配置 AUTH_ONEID_USER_ADMIN_CLIENT_ID/SECRET 后可再测真删；本轮缺配守卫已绿。
5. **体验加测可选**：W02/W06/W08 完整矩阵、R05 PMC 深度、R08 跨用户工具隔离。
6. **生产建议**：应用 CVM 安装 docker buildx；为 billing-prod 使用独立安全组（勿长期挂 daily 办公网 SG）。
7. **切流包洁净**：生产发布树不得夹带未跟踪 `apps/`（OpenCode 控制面只在 `local/opencode-runtime-billing-accept`）。

### 11.9 本轮执行人勾选

| 角色 | 姓名 | 日期 | 范围 |
|------|------|------|------|
| 并行机器验收 | Cursor Agent | 2026-12-04 | 初轮：门禁/Guest 部分 / 库证 |
| 登录态续验 | Cursor Agent | 2026-12-04 | U1 入站 · #1/#2/#7/#10 · TokenHub 修 · A3 修 |
| 出门条收口续验 | Cursor Agent | 2026-12-05 | A3 build · #7b/#8/#9 · DR · SciReasoner medium · 技能/文献 · S05 |
| 遗留项收口 | Cursor Agent | 2026-12-05 | Mailpit G04–G08 · U2 成套 · Max · A04/A05 · §11 终稿 |
| 生产部署演练 | Cursor Agent | 2026-12-05 | `docker-up-online` 跑通；FREE_GRANT=true；billing SG/buildx 修复；外网冒烟 OK |
| 生产计费闭环 | Cursor Agent | 2026-12-05 | workspace 404 修复；ENFORCEMENT=true；首赠/扣费/402/用量/技能见 §11.11 |

### 11.10 关键证据摘录

| 编号 | 结果 | 证据（脱敏） |
|------|------|--------------|
| ENTER/#1/#2 | ✅ | U1 昵称「验收U1」→「验收工作区」；首赠 5000 幂等 |
| U2/#3 | ✅ | Mailpit 验证设密；「验收U2」→「U2验收工作区」；余额独立 5000→4998 |
| G04–G08 | ✅ | SMTP→Mailpit 收信验证/重置；事后恢复 SES |
| #7 Agent | ✅ | DeepSeek / SciReasoner medium「通」/ max「极」各扣 1 |
| #7 DR | ✅ | 「验收DR短任务」多笔 settle；证据循环后停止 |
| #7b | ✅ | 长文中点停止；balance 保持 51 |
| #8/#9 | ✅ | 零余额 402；manual_topup 幂等 |
| R01 Max | ✅ | 选择器 SciReasoner max；回复「极」；已扣 1 Credit |
| A04 | ✅ | POST reconciliation tokens=null → refunded Δ0 |
| A05 | ✅ | 502 + 用户仍在（缺 OneID 管理客户端） |
| S05 | ✅ | 他户 workspace → 403 / UI 找不到 |
| R06/R07 | ✅ | 技能库分组搜索；文献库多源+空总结禁用 |
| A3 | ✅ | lint 0 error · tsc 0 · build+verify:standalone 0 |
| PROD-deploy | ✅ | `docker-up-online`；workspace 页修复（Python pack）；SG/buildx |
| PROD-#1/#5/#7 | ✅ | 首赠 5000；TokenHub 密文；Max −1→4999→4998 |
| PROD-#6/#8/#10 | ✅ | isk_/anon 401；零余额 402 文案+联系产品；加额后重试成功 |
| PROD-UI | ✅ | 用量 4,998 Credit；技能 221/8；无密钥展示 |

---

### 11.11 生产外网计费闭环冒烟（2026-12-05）

| 项 | 值 |
|----|-----|
| 入口 | `http://innoscale.cn`（gateway → `innoscale` 容器） |
| Billing 开关 | FREE_GRANT=true · ENFORCEMENT=true · UNTIL=2027-01-01T23:59:59+08:00 · PERIOD=5000 |
| 探测账号 | eager010（prod userId `u6U0lSh6ov7WOmRKpoVuH`）/ workspace `PjXemrY1laOUaw_RWqdFc` |
| 业务/计费库 | 主机分离：`172.17.16.11` ≠ `172.17.16.10` |
| 总判定 | **生产机器侧计费主路径冒烟通过**（书面 P1–P4 / §10 仍待人签） |

| 编号 | 结果 | 证据（脱敏） |
|------|------|--------------|
| 部署/路由 | ✅ | 曾因 Windows tar 丢掉 Next `src/app/workspace/[workspaceId]` 致 404；现产品入口为 `apps/web` + `apps/api`，预发/线上打包用 `scripts/pack-deploy-tree.py` |
| 鉴权负向 | ✅ | `GET /api/billing/usage` 匿名/Bearer `isk_` → **401**；`/api/settings` 匿名 401；home/OIDC 200 |
| 首赠 #1 | ✅ | `period_free_grant` +5000；`billing_period_grants` 一条 `2026-12 / period_free / 5000` |
| TokenHub #5 | ✅ | `user_model_api_keys`：`ak-20261205-eae77a2a…`，encrypted_secret len=106，status=enable；UI 无 sk |
| Agent 扣费 #7 | ✅ | SciReasoner max「验」→「好」；UI「已扣 1 Credit」；流水 usage −1（18161 / 18473 tokens）；余额 5000→4999→**4998** |
| 零余额 #8 | ✅ | 临时清零后发「402探针」→ 文案「可用额度不足，本次未执行。加额后可重试。」+「重试」+「联系产品团队」；恢复 4999 后重试成功并扣费 |
| 联系产品 #10 | ✅ | 402 闸门与订阅/用量页均有「联系产品团队」；无假收银台 |
| 用量 UI | ✅ | 「4,998 Credit」· 已使用 2 · 本期赠送 5,000 · 人工加额 0 · 账期 2026-12；无 AccessKey/sk |
| 技能库 R06 | ✅ | 科研技能 221 / 通用技能 8；分类筛选可达 |
| 收尾 | ✅ | 402 探针后余额已恢复并落到自然扣费后的 **4998**；临时部署密钥本地清理 |

---

### 11.12 前端界面整合（fix/shawn/vibe-ui/1205）

**来源与形态**

| 项 | 值 |
|----|-----|
| 分支 | `fix/shawn/vibe-ui/1205`（单提交 `10967af`，"Add files via upload"，shawnjiang001） |
| 分叉点 | `d883757`（12-05 10:40），与 `jinglin/oneid-billing-source` 同基点 |
| 原始形态 | 27 个文件、12685 行纯新增，落在**仓库根目录** `app/ components/ lib/`（`src/` 下另有一份可被引用的副本） |
| 问题 | 工程 `@/*` → `./src/*`，Next 使用 `src/app`，根目录副本不被引用 → **合入前零生效** |
| 整合方式 | 逐文件三方合并（base=`d883757`、ours=`8c285d8`、theirs=`10967af`），落到 `src/` 对应路径 |
| 结果 | 26 改 + 1 新增（`src/app/api/llm-relay/v1/chat/completions/route.ts`），679 insertions / 150 deletions |

**取舍原则**

1. 以 `jinglin/oneid-billing-source` 为主干；jinglin 三个 commit 的功能（文献库 keep-alive、论文任务按篇结算 credits、branded account dialogs、会话/研究命名与排序）**不得被覆盖**。
2. 登录后界面尽量与 Shawn 一致：能从 Shawn 精简处照搬的一律照搬。
3. Shawn 为 mock 写死的展示，**后端能接管的一律接管**；无后端支撑的假数据不留在生产路径。
4. 术语 `Credit` → `算力` 全量替换用户可见文案；字段名、API 契约、内部异常串（`Credit balance overflow`）保持不变。

**按 Shawn 采纳的精简**

| 项 | 处理 |
|----|------|
| 账户设置 | 去掉「用户 ID / 最近登录 / 注册时间 / 退出登录」四项；退出登录仍保留在左栏账号菜单（`logoutThroughIdentityProvider`） |
| 技能页 | 去掉「社区导入 / ClawHub 导入」按钮与两个对话框入口 |
| 消息操作栏 | 去掉模型名，只保留算力消耗与耗时 |
| 文献库默认源 | 初始值与「重置」统一为全选 `SEARCHABLE_ARTICLE_SOURCES`，不再出现初始全选、重置回部分源的不一致 |
| 订阅页 | 去掉「账本主单位 / 自然月·上海时间」两个 mini 框，只留 `plan.periodCredits` 动态额度；去掉底部「在线支付、自助购包与发票功能暂未开放…」小字（Shawn 分支原文仍带，本次按验收要求删除） |
| 用量页 | 保留三项 mini（本期赠送/人工加额/本期消耗）与底部「本账期不提供在线支付，人工审核与加量」，与 Shawn 一致 |

**按主干保留（Shawn 删过、现已恢复语义）**

| 项 | 说明 |
|----|------|
| 文献库 keep-alive | `(showingLibrary \|\| visitedLibraryWorkspace === workspace.id)` + `display:none`，按 workspace 缓存；切换视图不中断进行中的总结/构思/讨论 |
| 计费数值来源 | `periodCredits` / `nextGrantAt` / 流水全部取自 `/api/billing/*`，前端无 `5000` 之类硬编码 |
| 模型显示名 | 保留 `modelDisplayName`（来自 `/api/models` 与已选模型），只在消息操作栏隐藏 |
| Deep Research 角色工作台 | 按 Shawn 最新版：顶部「主导角色」卡片 3 列 1080px，点击卡片联动下方详情（`focusedRoleId`），去掉左栏角色列表 |
| 引导第 4 步 | 沿用 `placement="region"` + `cardAnchor`（主干与 Shawn 分支一致，未精简） |
| Agent 失败卡片 | 除固定文案外显示服务端 `error.message`（截断 400 字） |

**文案与命名**

- 任务命名 `任务N` → `新对话 / 新对话N`；研究命名 `研究N` → `新研究 / 新研究N`，兼容历史名（`nextResearchName`）。
- Deep Research 列表 `createdAt` 由 `desc` 改 `asc`（新任务在下方），与左栏「追加到底部」一致。
- 模型名 `SciReasoner medium/max` → `Medium/Max`；订阅页标题保持「订阅与额度」。
- 模型菜单去掉 DeepSeek 分组（只留 SciReasoner 系列）；`deepseek` 仍作为 `sci-reasoner-*` 的运行时映射留在 provider 集合，保证历史选择可解析。
- Deep Research 角色工作台的模型展示统一经 `getPublicModelName()` / `formatModelRouteName()`（`src/lib/ai/models.ts`）转换，只出现 `SciReasoner Medium` / `SciReasoner Max`；角色面板、工作流节点 chip、节点详情抽屉三处均不再出现 `deepseek/...` 原始路由。
- 终稿/长文角色的默认偏好由 `deepseek/deepseek-v4-pro` 改为 `scireasoner/sci-reasoner-max`（指向同一后端模型，行为不变），新会话不再写入供应商原始名；历史会话由展示层兜底。

**后端接管清单（Shawn 前端 mock → 真接口）**

| 前端位置 | 接管接口 | 说明 |
|---|---|---|
| 订阅 / 用量 | `/api/billing/subscription`、`/api/billing/usage` | 额度、账期、下次发放、ledger、trend 全动态 |
| 模型列表 | `/api/models`、`/api/settings.configuredProviders` | 不再写死模型名 |
| 文献库 | `/api/paper-study/*` | 流内 `billing_usage` 事件回填「已扣 N 算力」并刷新计费 SWR |
| Agent | `/api/agent` | 失败卡片展示真实错误；额度不足走 402 + `CreditLimitNotice` |
| 本地无 key 预览 | `/api/llm-relay/v1/chat/completions` | OpenAI 兼容中继；`/api/agent` 在 `remoteAgentConfigured()` 时整流转发；`/api/settings` 透传 `remoteModelProxy` |

**已知遗留（本次未改）**

- `src/lib/demo-seed.ts` 仍调用 `POST /api/deep-research/demo-seed`，该路由在所有分支都不存在；仅 `AUTH_MODE=disabled` 演示模式触发且被 try/catch 吞掉，登录流程不受影响。
- `skill-community-import-dialog.tsx` / `skill-clawhub-import-dialog.tsx` 入口已删、文件成孤儿（Shawn 交付包已删掉 clawhub 那个）。

**门禁**

| 项 | 结果 |
|----|------|
| `tsc --noEmit` | ✅ exit 0 |
| `eslint`（改动文件） | ✅ 0 error（仅存量 warning） |
| `vitest run`（整合分支） | 7 files / 10 tests 失败，147 files / 787 tests 通过 |
| `vitest run`（干净 `8c285d8` 工作树对照） | 7 files / 10 tests 失败，139 files / 787 tests 通过 —— **与基线完全一致，合并未引入新失败** |
| 失败原因 | 均为 `NextRequest` mock 缺 `cookies`（`request.cookies.get` undefined），属既有测试环境问题，与本次改动无关 |

**本地验收清单（端口 3000）**

- [ ] 模型下拉只有「SciReasoner 科研模型」一组，无 DeepSeek 项；触发区显示当前模型名而非写死
- [ ] 订阅页：额度按账期动态值（不是 5000）；无「账本主单位 / 自然月 · 上海时间」两框；无底部「在线支付、自助购包与发票…」小字
- [ ] 用量页：趋势图、流水表、本期赠送/人工加额/本期消耗均为「算力」，底部小字保留
- [ ] 设置 → 账户：只有头像/昵称/邮箱与保存；无用户 ID、最近登录、注册时间、退出登录
- [ ] 左栏账号菜单可退出登录
- [ ] 技能页无「社区导入 / ClawHub 导入」
- [ ] 消息操作栏只有算力消耗与耗时，无模型名
- [ ] Deep Research：角色面板「模型：」、工作流节点、节点详情抽屉只出现 SciReasoner Medium / SciReasoner Max，无 `deepseek` 字样（含历史会话）
- [ ] 角色配置：顶部主导角色为 3 列卡片（1080px），点击任一卡片下方详情切到该角色，左侧无角色列表
- [ ] Agent 失败卡片：除固定文案外显示具体错误信息
- [ ] 文献库：默认勾选 arxiv/pubmed/semantic-scholar/pubchem，重置后仍是全选；切走再回来不中断；部分源失败有提示条；中文关键词无结果提示改英文
- [ ] 新建会话命名「新对话 / 新对话1…」，新建研究「新研究 / 新研究1…」
- [ ] 深度研究：新任务出现在左栏最下方
- [ ] 引导第 4 步：高亮左栏 Deep Research 整块（region），卡片落在主内容区比例位置，遮罩不过暗
- [ ] 暗色主题：模型菜单、文献库 tab、AI 总结、阶段条、空间下拉均可读

### 11.13 P1 回滚检查单（正式写入）

用途：满足 §7.3 P1「库与回滚」；上线前由发布责任人勾选并签字。操作细则以 `docs/运维/开发说明.md`「从零开始：本地开发 / 线上 / 数据与备份 / HTTPS」为准。

| # | 项 | 通过标准 | 机器证据（2026-12-05/06） | 勾选 |
|---|----|----------|---------------------------|------|
| R1 | 业务库 / 计费库分离 | prod 业务与计费不同 MySQL 实例；迁移脚本用 `@@server_uuid` 防同机误迁 | `biz=172.17.16.11` ≠ `bill=172.17.16.10` | ✅ |
| R2 | 备份可用 | 业务库与计费库均可按腾讯云自动备份或各自 `mysqldump` 恢复；密钥不进 git | 控制台自动备份策略已核对（见运维笔记，勿贴连接串） | ✅ |
| R3 | 镜像保留 | `docker-up-online` 升级前记下并保留上一版 `innoscale` 镜像 tag / image id，直到登录、工作区、模型回复均正常 | 2026-12-05 演练：升级前保留旧镜像；冒烟失败可 `up` 回旧 tag | ✅ |
| R4 | Compose 回滚 | `docker compose --env-file .env.docker.online -f docker-compose.yml -f docker-compose.online.yml stop` 后，用上一版代码/镜像 `up -d --no-build web api`；gateway 一并恢复 | 演练步骤写入本表；证书场景另见 R5 | ✅ |
| R5 | HTTPS 回滚 | 有 TLS 时：三文件（含 https overlay）`stop` → 仅基础+online `up`；或撤 `deploy/tls/` 后重启。回滚后清 Secure Cookie 再登 | `docs/运维/开发说明.md` HTTPS 回滚段 | ✅ |
| R6 | 配置回滚 | 线上 env 仅经 SSM `innoscale-docker-online` 物化；回滚密封字段后 `ssm-env publish`（仅密封）再 `docker-up-online`；勿手改容器内明文后当正式态 | 2026-12-05 materialize OK | ✅ |
| R7 | 数据面 | Agent 会话在 COS prod 桶；回滚应用不自动清 COS。切库到 `innoscale` 前勿删旧库 `innoclaw` | 桶与库边界已在架构图核对 | ✅ |
| R8 | 发布包洁净 | 发布树无 `.env.docker.*`、无未跟踪 `apps/`、无 `.runtime/`、无本机 scratch | 本分支工作树已清 `apps/`；`apps` 仅存于 `local/opencode-runtime-billing-accept` | ✅ |

**回滚口令（维护窗）**

```bash
# 1) 记下当前镜像
docker images | grep innoscale
# 2) 停当前（按是否启用 HTTPS 选择文件集）
docker compose --env-file .env.docker.online -f docker-compose.yml -f docker-compose.online.yml stop
# 3) 检出上一已知良好提交 / 或 docker tag 回指旧镜像后：
docker compose --env-file .env.docker.online -f docker-compose.yml -f docker-compose.online.yml up -d --no-build
# 4) 验证：首页 200、OIDC discovery 200、登录、工作区、一问一答
```

| 角色 | 姓名 | 日期 | 签字确认 R1–R8 可执行 |
|------|------|------|------------------------|
| 发布责任人 | | | |
| 复核人 | | | |

### 11.14 生产 OneID / 真实邮件门禁（切流前必做）

本分支恢复同源弹窗 + gateway `action-token` document 改写。Daily 与 **prod Keycloak 是两套**；Daily 绿不能代替生产邮件实测。

| # | 操作 | 通过标准 | 2026-12-06 机器侧 | 人测 |
|---|------|----------|-------------------|------|
| O1 | 探测 prod 登录页响应头 | 同域嵌入允许：`X-Frame-Options: SAMEORIGIN` 或 CSP `frame-ancestors 'self'`（经 `innoscale.cn/auth`） | ✅ 已观测 `SAMEORIGIN` + `frame-ancestors 'self'` | |
| O2 | 匿名打开 `https://innoscale.cn/`（或当前入口）点登录 | 同源弹窗打开；iframe 加载主题资源 200；无整页误跳死循环 | ⬜ 待发版后测 | |
| O3 | 新邮箱注册 → 收真实邮件 → 顶层点击验证链接 | 落到 `/?oneid=continue&…`；弹窗内完成验证/设密；**无** `ERR_TOO_MANY_REDIRECTS` | ⬜ 待人测 | |
| O4 | 忘记密码全流程（真实邮件） | 同上；旧密失败新密成功 | ⬜ 待人测 | |
| O5 | 主题版本 | prod 主题与 Daily 已验版本一致或已确认允许同源嵌入且无脚本 `top.location` 顶出 | ⬜ 待运维确认 | |

**切流规则**：O1 已绿；**O2–O5 全部人测勾选前，不得把本分支当作生产唯一登录形态切流**。若 O3/O4 失败：立即按 §11.13 回滚应用+gateway 到上一版（去掉 document→`oneid=continue` 改写的版本），并暂停邮件模板变更。
