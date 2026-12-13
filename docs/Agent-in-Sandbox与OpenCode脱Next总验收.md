# InnoScale Agent-in-Sandbox · OpenCode · SPA 总验收（历史）

> **地位**：改造期出门条档案。**现行运行拓扑以 [架构.md](./架构.md) 为准**；本地/线上起法见 [开发说明.md](./开发说明.md)。下文保留当时的签收清单与性能门槛（§7），不再作为日常开发合同。

本文曾是 **Agent 进沙箱 + OpenCode Runtime 镜像 + 前端 SPA 重构** 的出门条：架构边界、联调门禁、功能/性能验收、退役清单、Daily 切流签收。

- **对照文档**  
  - 执行引擎、线协议、源码 pin、删除 `plugins/` → [`InnoScale-OpenCode-Runtime改造需求.md`](./InnoScale-OpenCode-Runtime改造需求.md)  
  - 沙箱配额、生命周期、L0–L3、Broker → [`InnoScale-Sandbox弹性扩容需求.md`](./InnoScale-Sandbox弹性扩容需求.md)  
  - Credit 账本 / TokenHub / OneID 产品原则 → [`计费与Daily总验收.md`](./计费与Daily总验收.md)（账本条款仍以该文为准；本文只验「资格门闩如何挡住 ensure」）  
  - 官方 App 构建物合同 → [`OpenCode-App构建物交接.md`](./OpenCode-App构建物交接.md)  
  - 前端壳与 mock 场景 → [`apps/web/README.md`](../apps/web/README.md)  
  - 运行时冒烟与本地起法 → [`开发说明.md`](./开发说明.md)「Agent 运行时：OpenCode」
- **分支基线**：`local/opencode-runtime-billing-accept`（远程同名；父提交 `feature/opencode-runtime` `fc3da59` + 计费合入）。
- **验收环境**：本机 Daily `http://127.0.0.1:3000`（或生产形态 Compose：Nginx → `apps/web` 静态 + `apps/api` + Gateway；同域 `/auth` → daily Keycloak；业务 / 计费 MySQL；COS daily 桶；AGS 沙箱）。
- **原则**：每一步以**用户能感知的结果**为准；工程绿灯只是前提，不是签收本身。

---

## 1. 目标与非目标

### 1.1 目标（一句话）

**每个活跃 Agent 会话跑在独立沙箱里的 OpenCode 进程；浏览器只连 InnoScale 控制面；产品壳是 Vite/React SPA；生产入口不再依赖 Next 业务进程；对话回显仍只认 COS。**

### 1.2 必须同时成立的六件事

1. **Agent in Sandbox**：工具与工作目录在沙箱内；应用容器不做 Agent `execInWorkspace` 主路径。  
2. **OpenCode 是唯一交互 Agent 引擎**：线协议是 OpenCode HTTP/SSE；Gateway **原样转发**，不译成 UIMessage。  
3. **镜像与 App 同 pin**：`innoscale-opencode-runtime:<pinId>` 与官方 App 构建物协议一致；业务代码禁止 `import resource/opencode`。  
4. **控制面脱 Next**：`apps/api`（Fastify）鉴权 / Gateway / Relay / L1 / Billing 资格；**禁止** `import 'next'` / `next/*`。  
5. **前端脱 Next**：`apps/web`（Vite + React）只做租户壳 + `#opencode-slot`；聊天气泡 / 工具卡 / permission 不自研。  
6. **清理遗留**：生产无 Next 业务入口；无 `POST /api/agent` UIMessage 主路径；无 `plugins/`；无 `bin.innoscale`；无 `AGENT_RUNTIME=legacy`（I7 后）。

### 1.3 非目标（本验收不签）

| 不做 | 说明 |
|------|------|
| 用 OpenCode 换掉整个产品前端 | workspace / 计费 / DR 编排壳仍是 InnoScale |
| 自建 Kubernetes / 读 `K8S_*` | 沙箱走 AGS（缺独享时 CVM） |
| 把自研 tools / CLI 做成 OpenCode plugin | 直接删除，不硬适配 |
| 用 notes / 旧 MemoryPanel 冒充 L3 | L3 必须是可注入的 Memory Store |
| 在线支付 / 按核时扣 credit 收银台 | Billing 仍是资格 + Credit 账本 |
| 付费扩容 / 自选规格 / 第 3+ 并发 | 限免期：每用户 ≤2 × 4C8G10Gi |
| 未过本文出门条就对生产切流 | Daily 绿 + 报告齐才进 P 签收 |

### 1.4 与旧验收文档的关系

| 文档 | 管什么 | 本文怎么用 |
|------|--------|------------|
| `计费与Daily总验收.md` | 5000 credit、TokenHub sk、Cookie 身份、假支付清理 | **账本条款继续生效**；本文额外要求：余额 ≤0 时 **不调用 Broker**，控制面 `continue` 回 402 + `billing` 块 |
| Runtime / Sandbox 需求 | 架构合同 | 本文是其 **可勾选出门条 + 操作手册** |
| 旧 Next 单体 Daily 清单（工作区「AI 暂未就绪」等） | 改造前壳 | 仅作回归对照；主路径以 SPA + Gateway 为准 |

---

## 2. 验收拓扑（改造后合同）

```text
浏览器（INNOSCALE_session*）
  │
  ▼
Nginx
  ├─ /auth/*        → Keycloak
  ├─ /api/opencode/*→ 控制面 Gateway（原样代理 OpenCode HTTP/SSE）
  ├─ /api/*         → 控制面 apps/api（鉴权 / 会话 / Billing 资格 / Relay）
  ├─ /opencode-app/*→ 官方 App 静态（同 pin）
  └─ /*             → apps/web 静态 SPA
         │
         ▼
控制面 apps/api
  ├─ Auth（cookie 签名校验；不直读明文当身份）
  ├─ Billing 资格（ensure 之前；402 不调 Broker）
  ├─ 会话映射 MySQL（productSessionId ↔ sandboxId ↔ opencodeSessionId ↔ runtimePin）
  ├─ L1 COS 读写 · L3 Memory 注入 · L2 checkpoint 索引
  ├─ LLM Relay（平台密钥只在这里；沙箱只有短时中继凭证）
  └─ Sandbox Broker → AGS/CVM（每活跃会话一台；用户 ≤2）
         │
         ▼
     沙箱（general 4C/8Gi/10Gi）
        ├─ L0 工作区挂载
        └─ OpenCode Runtime（active pin 镜像）
              ├─ 内置工具 / permission / 官方 MCP·skill
              ├─ SQLite = L2 执行投影（不是产品回显源）
              └─ 模型请求只打控制面 Relay
```

**硬约束**

| 约束 | 通过标准 |
|------|----------|
| 浏览器不直连沙箱 | DevTools 无沙箱内网地址 / OpenCode 密码；抄到的地址直连失败或不可达 |
| COS 是 L1 唯一权威 | 毁沙箱 / 换浏览器 / 清 localStorage 后，rail 仍能打开已同步对话 |
| SQLite ≠ 产品历史 | 不得以「沙箱没了所以对话没了」为借口 |
| 分层目录 | Broker 只改 `apps/api/src/broker/`；前端只改 `apps/web`；Runtime 只改 `resource/opencode/`（及镜像交付）；业务禁止 import upstream |
| `apps/api` 无 Next | 全仓控制面依赖图无 `next` / `next/*` |

---

## 3. 状态合同：改造前 → 改造后（签收对照）

| 维度 | 改造前（不通过） | 改造后（必须） |
|------|------------------|----------------|
| 进程 | Next 单体：页面 + agent loop + 同盘工具 | `apps/api` + `apps/web` + 每会话一台沙箱 OpenCode |
| Agent 入口 | `POST /api/agent` UIMessage 流 | Gateway `/api/opencode/*`；产品侧 `POST .../runtime` `intent=continue` 才起沙箱 |
| Agent UI | `useChat` / `agent-panel` / 自研工具卡 | 官方 `@opencode/app` 嵌进 `#opencode-slot` |
| 工具 | `createAgentTools` + `execInWorkspace` | 只用 OpenCode 内置工具；仓库无 `plugins/` |
| 部署入口 | `next start` / standalone Next | 生产 Compose：**无** Next 业务入口 |
| 开关 | （无或默认 legacy） | **现行仅** `AGENT_RUNTIME=opencode`（legacy 已删） |
| 配额 | 与编排抢应用机 | 第 3 个活跃 ensure → **429** + 可读文案 |
| 欠费 | 进程内门闩 | 控制面 402 + `code: billing_rejected` + `billing` 块；**Broker 调用次数为 0** |

---

## 4. 环境与工程门禁（每日开测前）

### 4.1 命令（全部退出码 0）

根仓（`src/app` 可残留对照；Compose 不启动 Next）：

```bash
npm run lint
npm test
npx tsc --noEmit
npm run build   # apps/web（Vite）+ apps/api（tsup）；不再跑 Next / verify:standalone
```

控制面与前端（**本架构必跑**）：

```bash
npm --prefix apps/api run typecheck
npm --prefix apps/api test
npm --prefix apps/web run typecheck
npm --prefix apps/web run lint
npm --prefix apps/web test
npm --prefix apps/web run build
```

OpenCode / Gateway 真链路（有引擎时）：

```bash
# 见 docs/开发说明.md；gate 4–6 为 I1 / 契约 / 浏览器探针证据
./scripts/opencode-smoke.sh
# 可选：./scripts/opencode-smoke.sh browser
```

匿名烟测（网关起来后）：

```bash
node scripts/accept-billing-opencode-smoke.mjs
```

### 4.2 启动与连通

| # | 检查 | 通过标准 |
|---|------|----------|
| E-ENV-1 | Daily MySQL / Billing MySQL 安全组含本机出口 | `assert-mysql-url` 对 `DATABASE_URL` 与 `BILLING_DATABASE_URL` 均 OK |
| E-ENV-2 | 物化 env | `scripts/ssm-env.* materialize`；含 `AUTH_SECRET`、`TOKENHUB_*`、`BILLING_*`、`COS_*`、`AGENT_RUNTIME=opencode`、`OPENCODE_PASSWORD`、`RELAY_KEY`（或等价中继配置）；**密钥未进 git** |
| E-ENV-3 | Compose | `scripts/docker-up-local.ps1`（或 `.sh`）成功；同域 gateway；OIDC discovery 200 |
| E-ENV-4 | 运行时开关 | 生效 env 中 `AGENT_RUNTIME` **恰好**为 `opencode`（其它值启动失败，不静默回 legacy） |
| E-ENV-5 | 迁移 | 业务库含 `agent_runtime_sessions`、sandbox 表（`drizzle/0008`/`0009` 及既有计费迁移）；计费库迁移按计费文 |
| E-ENV-6 | Pin / 镜像 | `resource/opencode/pins/active.json`（或交付清单）与线上/本地镜像 tag、`GET /api/agent-runtime/config` 的 `activePin` 一致 |
| E-ENV-7 | App 构建物 | `/opencode-app/<pinId>/manifest.json` 可达；`pinId` = 目录名 |
| E-ENV-8 | Broker Provider | Daily 可用 `ags`（或合同内本地 Provider 仅限开发）；**online 禁止 `local_exec`** |

### 4.3 开测第一屏

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| E01 | 匿名打开产品首页 | SPA/壳品牌可读；无 OpenCode 密码墙；无首页 iframe 登录遮罩 |
| E02 | 已登录硬刷新工作区 | 会话 rail 可列出（来自 COS API）；Agent 区不误报「接口尚未就绪」若控制面已部署 |
| E03 | `GET /api/agent-runtime/config` | 200；`agentRuntime: "opencode"`；同源 gateway / app base；含 `activePin` |
| E04 | 匿名 `GET` usage / settings / runtime | 401/403；`Bearer isk_` 不得成功 |

---

## 5. 联调门禁（I1–I8）

未过对应门禁不得宣称该波次完成。证据：命令输出、HAR/截图（脱敏）、映射表行、实例列表。

| ID | 参与 | 出门一句话 | 最小证据 |
|----|------|------------|----------|
| **I1** | Runtime ↔ 控制面 | Gateway 打通真 OpenCode | `opencode-smoke` gate4：prompt 受理；SSE 有 `message.part.*`（或 2.x 等价事件）；permission ask/reply ≥1 |
| **I2** | 控制面 ↔ 前端 | 前端只经控制面嵌入 | 真 cookie；网络面板只有产品源；槽内有内容；**无** OpenCode 密码页（E1） |
| **I3** | Runtime ↔ 前端 | App 与镜像同 pin | manifest.pinId = 模块 pinId = 运行时 `runtimePin` = `active.json` |
| **I8** | Broker ↔ 控制面 ↔ Runtime | **只有 Broker 能起停实例** | 控制面不 `docker run`；ensure→endpoint→release 后进程/实例消失；第 3 台 429 |
| **I4** | 四人竖切 | 真链路快乐路径 | 登录 → continue → 官方 App 一轮流式 → 工具成功 → 写 COS → release；浏览器**无**沙箱直连 |
| **I5** | 四人 | 毁实例 / 换浏览器仍回显 | 销毁沙箱后 rail 从 COS 打开（F8）；清 localStorage + 换浏览器（F8b）；有 checkpoint 时 restore 另勾 |
| **I6** | Broker ↔ 前端（控制面备） | 429 与 Billing 门闩 | 第 3 会话 429 文案；余额 ≤0 时 Broker API 次数为 0；前端欠费/配额卡片可读 |
| **I7** | 四人 | 退役可切流 | §8 清理清单全勾；生产 Compose 无 Next 业务入口；默认 opencode；无 legacy |

**波次建议顺序**（与需求 §7 对齐）：I1/I2/I3/I8 → I4 → I5/I6 → I7。

---

## 6. 出门条总表

### 6.1 架构与分层（A）

| # | 项 | 通过标准 |
|---|----|----------|
| A1 | Daily 拓扑 | 同域 Nginx；控制面 + 前端 + Gateway；daily Keycloak / MySQL / COS；与 prod 账本、桶隔离 |
| A2 | 目录边界 | Broker ⊆ `apps/api/src/broker/`；`apps/api` 无 next；业务无 import `resource/opencode`；前端无 import `mock-app` 进生产包 |
| A3 | 工程门禁 | §4.1 所列命令退出 0；共享 fixture `apps/api/src/testing/fixtures/agent-runtime.json` 与前端契约测试一致 |
| A4 | 特性开关 | 验收构建 `AGENT_RUNTIME=opencode`；非法值失败；I7 前可回滚说明齐全，I7 后无 legacy 分支 |
| A5 | 契约形状 | `GET/POST .../runtime`：**禁止用 404 表示「无权」**（须 403 + `code`）；402/429 体含 `billing` / `quota`；`open` 不起沙箱，`continue` 才绑定 |

### 6.2 OpenCode 镜像与官方 App（R）

| # | 项 | 通过标准 |
|---|----|----------|
| R1 | 源码 pin | `resource/opencode/upstream/<pinId>/`（或组织可控 submodule）可离线构建 |
| R2 | Runtime 镜像 | `innoscale-opencode-runtime:<pinId>` 可拉起；健康检查通过；与 AGS tool/entrypoint 合同一致 |
| R3 | 官方 App | 按 [`OpenCode-App构建物交接.md`](./OpenCode-App构建物交接.md) 交付；每个请求带 `x-innoscale-session`；`server.url` 为绝对 Gateway 地址；不带 OpenCode 密码 |
| R4 | 同 pin | I3 通过；升 pin 后新会话用新 pin，旧会话记录仍显示旧 `runtimePin` |
| R5 | 升 pin 冒烟 | 需求 §8.3：构建镜像+App → Gateway 一轮流式 → read/shell → interrupt → permission → L1/checkpoint 非空 |
| R6 | 无业务 plugin | 仓库**不存在** `plugins/`；无 InnoScale OpenCode plugin 包；无 `bin.innoscale` |

### 6.3 Agent in Sandbox / Broker（S）

| # | 项 | 通过标准 |
|---|----|----------|
| S1 | 工具在沙箱 | bash/文件工具在沙箱内执行；规格 general **4C / 8GiB / 10GiB** |
| S2 | 每会话一台 | 同 product session 多轮复用同一 sandbox；禁止静默多会话共用一台 |
| S3 | 限免并发 | 同用户第 3 个 ensure → **429**；`quota.limit=2`；已有 2 台可续聊 |
| S4 | L0 | 工作区挂载可达；跨用户零串盘 |
| S5 | L2 checkpoint | TTL/手动 reclaim 前 checkpoint 成功；失败可观测，禁止静默当成功 |
| S6 | 冷恢复 | 销毁后同 session 再 continue：能继续任务或明确 `degraded`/`failed`，不 500 |
| S7 | L3 Memory | 稳定认知写入 **COS Memory Store** 且**每轮注入**；**不以 notes 为权威** |
| S8 | 仅 Broker 起停 | I8；online 无 `local_exec` |
| S9 | 核时/事件 | `sandbox_events`（或等价）可查 ensure/release；本阶段不要求按核时扣 credit |

### 6.4 前端 SPA 与嵌入（W）

| # | 项 | 通过标准 |
|---|----|----------|
| W1 | 壳在 `apps/web` | Vite 生产静态；深链接回退 `index.html`；无 App Router 作为 Agent 主壳 |
| W2 | E1 | 登录用户打开会话：**不出现** OpenCode 密码 / pair 墙 |
| W3 | E2 | 流式 / permission once·always·reject / 打断与该 pin 官方 App 一致 |
| W4 | E3 | 402 欠费卡、429 配额卡可读；「已处理，继续对话」发 `continue` |
| W5 | E4 | 升 pin 时 App 与 runtime 一起换并有冒烟 |
| W6 | E5 | 跨租户 session/directory → Gateway/控制面拒绝；前端有失败态 |
| W7 | 槽位唯一 | Agent 交互只在 `#opencode-slot`；无自研气泡/工具卡主路径 |
| W8 | 网关观察 | 连续无回应出现「连接中断」遮罩且**不卸载** App；恢复后遮罩消失 |
| W9 | 登录失效 | 401 → 外壳接管重新登录；官方 App 密码框即使闪现也须被卸下 |
| W10 | 冷会话 | `state: cold` 显示启动沙箱，不假装有本地历史；历史只认 COS |

### 6.5 控制面 Gateway / Relay / L1（C）

| # | 项 | 通过标准 |
|---|----|----------|
| C1 | Gateway 五件事 | cookie+workspace 校验 → 解析映射 → Ticket 转发 → SSE 续订 → permission reply |
| C2 | 协议纯洁 | **禁止**把 OpenCode 事件译成 UIMessage 再给前端 |
| C3 | 会话映射 | MySQL 持久化；禁止只放进程内存；字段含 product/opencode/sandbox/runtimePin/state |
| C4 | Relay | 沙箱无长期平台 `*_API_KEY`；出站经 Relay；用户 TokenHub sk 密文仅服务端 |
| C5 | L1 同步 | idle/离开/销毁前可见对话已进 COS；rail API 只读 COS |
| C6 | `open` vs `continue` | `open` 不起机；`continue` 才 ensure + 建首个 runtime session |
| C7 | DR | 编排在控制面 + MySQL；执行走同一 Gateway；running 不靠进程内 Map 作权威（I7） |

### 6.6 Billing 门闩（与计费文对齐的子集）（B）

完整 Credit / TokenHub / OneID 仍按 [`计费与Daily总验收.md`](./计费与Daily总验收.md) §7–§8。本架构额外：

| # | 项 | 通过标准 |
|---|----|----------|
| B1 | 资格在 ensure 前 | `balanceCredits ≤ 0`（或合同 `InsufficientCredits`）→ 402；**Broker ensure 次数 = 0** |
| B2 | 响应形状 | `code: "billing_rejected"`；`billing.status` / `reason` / `balance` / `currency: "Credit"`（或合同约定）/ `rechargeUrl` |
| B3 | 身份 | 仅 Cookie；`Bearer isk_` → 401/403 |
| B4 | 密钥 UI | 设置/用量/Network **无** sk / AccessKey / CAM 明文 |
| B5 | 隔离 | Billing 不读写 COS/K8s settings；Sandbox 不读 Billing 表 |

### 6.7 清理遗留 Next / legacy（X）— **I7 硬门**

| # | 项 | 通过标准 |
|---|----|----------|
| X1 | 生产入口 | Compose / 线上进程：**无** `next start` 业务容器作为用户流量入口 |
| X2 | Agent 旧路 | 删除或永久 410/501：`src/app/api/agent/**` UIMessage 主路径；全仓无 `toUIMessageStreamResponse` 主路径 |
| X3 | 旧 UI | 删除主路径：`src/components/agent/**`、`useChat` Agent 主面板、`agent-stream-manager` |
| X4 | 旧工具面 | 删除 Agent 用自研 `src/lib/ai/tools/**` 主注册；Agent 不再调用同盘 `execInWorkspace` |
| X5 | plugins / CLI | 仓库无 `plugins/`；`package.json` 无 `bin.innoscale` |
| X6 | 开关 | 删除 `AGENT_RUNTIME=legacy` 分支与相关 UI 入口 |
| X7 | 静态托管 | Nginx：`/` → `apps/web` 构建物；`/api` → 控制面；`/opencode-app` → App；深链接 OK |
| X8 | 搜索验收 | 全仓检索无「生产仍依赖 Next 渲染 Agent」的路径；文档与脚本不再教 `npm run dev` 起业务 |

---

## 7. 性能出门条

### 7.1 OpenCode / Gateway（需求初值）

| 项 | 目标 |
|----|------|
| 冷 ensure → Runtime 就绪 | ≤ **60s**，超时有进度事件 |
| 热 prompt 受理 | ≤ **500ms**（不含首 token） |
| 首 token | 记录基线，相对改造前说明差异 |
| Gateway | 单会话 SSE 不得拖死控制面事件循环 |

### 7.2 Sandbox / Broker（限免 general）

取 P95（附 P50/P99）。与 [`InnoScale-Sandbox弹性扩容需求.md`](./InnoScale-Sandbox弹性扩容需求.md) §9.2 对齐：

| ID | 指标 | 门禁 |
|----|------|------|
| P1 | 热绑定 → 首条轻量命令 | ≤ 2s |
| P2 | 冷启动可 exec（AGS） | ≤ 15s |
| P3 | 已绑定轻量 exec 往返 | ≤ 500ms |
| P4 | 回收完成并可再 ensure | ≤ 30s |
| P5 | 含 restore 的冷 ensure | ≤ 20s |
| P6 | 第 3 会话 429 | 快速返回；禁止 SSE 挂死 |
| P7 | 应用机保护 | 沙箱打满 CPU 时应用容器 CPU 不近似线性跟涨 |
| P8 | 无租约泄漏 | 测试账号回收窗口后活跃实例归零（或仅配置缓冲） |

实测参考：[`ags-cold-start-2026-12.md`](./ags-cold-start-2026-12.md)（OpenCode 镜像冷启动约 5s 量级；验收仍以本表门禁为准）。

---

## 8. Daily 人工操作手册

角色：A 管理员 · U1/U2 两用户 · U3 零余额（关首赠）· G 访客。双用户禁止共用同一浏览器配置。

### 8.1 身份与壳（摘要）

完整 OneID / 访客步骤仍执行计费文 §8.1；本架构补强：

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| G-SPA-1 | G 打开 `/` | SPA 首屏；无 iframe Keycloak 遮罩 |
| G-SPA-2 | 登录后进 workspace | rail 可见；Agent 区为冷启动/槽位，不是旧 `agent-panel` |
| S-AUTH-1 | 无 Cookie 调 `/api/opencode/*` | 401 |
| S-AUTH-2 | U2 打开 U1 的 runtime/session | 403 + `code`（不是 404） |

### 8.2 真链路竖切（对应 I4）

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| V01 | U1 登录 → 新建/打开会话 → 点继续对话 | `continue` 后 state→ready；官方 App 挂进 `#opencode-slot` |
| V02 | 发一条简单问题 | 流式可见；Network 仅同源 `/api/opencode/...` |
| V03 | 触发需审批工具 | App 内 once/always/reject；选一次后继续 |
| V04 | 读文件 / shell | 在沙箱内成功；应用容器无对应用户 cwd 的同盘 agent exec |
| V05 | 停止/打断 | 状态收敛；无永久「连接中」 |
| V06 | 刷新页面 | 可续订或明确恢复；已同步内容不丢 |
| V07 | DevTools | 无沙箱 IP/端口；无 OpenCode 密码；无平台主密钥 |

### 8.3 回显与恢复（I5）

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| H01 | 对话若干轮后销毁/release 沙箱 | rail 仍列出会话；打开可见已同步消息（COS） |
| H02 | 清 localStorage + 换浏览器登录 | 同账号同工作区仍能打开该会话 |
| H03 | 再 continue | 有 checkpoint 则恢复执行现场；否则明确 degraded/failed 文案 |
| H04 | 未同步完就杀进程 | 未进 COS 的回合标失败；不得谎称完整历史在 SQLite |

### 8.4 配额与计费门闩（I6）

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| Q01 | U1 同时 ensure 第 1、2 个会话 | 两台沙箱；可并行干活、文件不串 |
| Q02 | 第 3 个会话 continue | **429**；前端配额卡列出占用会话；可点切换 |
| Q03 | release 一台后再 continue | 成功 |
| Q04 | 关首赠注册 U3 或扣至 ≤0 | continue → **402**；Broker 无新 ensure；欠费卡可读 |
| Q05 | Admin 加额后重试 | 可 continue；卡片消失并挂载 App |
| Q06 | 计费文 #1–#12 / T01–T06 | 仍须通过（首赠、幂等、隔离、TokenHub 密文、isk_ 失败等） |

### 8.5 隔离与负向

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| N01 | U1/U2 并行写不同文件 | 零交叉；Memory/checkpoint 不串 |
| N02 | 从日志抄沙箱地址浏览器直连 | 失败或不可达 |
| N03 | 控制面进程重启 | 映射在 MySQL；会话不靠内存 Map 找回 |
| N04 | Gateway 短暂断开 | 连接中断遮罩；恢复后可续；不误卸导致丢上下文提示失控 |
| N05 | `AGENT_RUNTIME` 非法值 | 启动失败；不静默当 legacy |
| N06 | 生产形态误配 `local_exec` | 拒绝或告警；不得当 online 默认 |

### 8.6 退役切流检查（I7）

| 编号 | 操作 | 通过标准 |
|------|------|----------|
| D01 | 生产 Compose up | 用户流量只打到 SPA + `apps/api`；无 Next 业务容器 |
| D02 | 全仓 ripgrep | 无 `plugins/innoscale-cli`、无 `bin.innoscale`、无主路径 `toUIMessageStreamResponse` |
| D03 | 升 pin 一次 | 新会话新 pin；旧会话旧 pin 记录仍在；冒烟 §6.2 R5 |
| D04 | 快乐路径再跑 V01–V07 | 与 I4 同等通过 |
| D05 | 文档 | `开发说明.md` / README 入口改为 SPA+控制面；不再教 Next 起 Agent |

---

## 9. 典型 Case（报告必含）

| Case | 场景 | 要证明什么 |
|------|------|------------|
| **C1 双会话** | U1 同时 2 个 Agent，各写文件、跑命令 | 两台 4C8G10Gi；不串盘；第 3 个 429 |
| **C2 回收再续** | 改文件 → reclaim → 同 session「继续」 | L2 恢复或显式 degraded；找得到先前文件/目标 |
| **C3 记忆注入** | 明确偏好 → 晋升 → 新沙箱问偏好 | 答对；证据来自 Memory Store，不是 notes |
| **C4 两用户** | U1/U2 并行 C2 类操作 | 零交叉 |
| **C5 应用机不扛活** | 沙箱打满 CPU | 负载在沙箱侧；应用机无明显跟涨 |
| **C6 对话回显** | 换浏览器打开同一 Agent | COS L1 仍在 |
| **C7 脱 Next** | 生产形态只起 SPA+api | 无 Next 入口；无旧 `/api/agent` 成功聊完一轮 |
| **C8 同 pin 嵌入** | 真 App + 真镜像 | I3；E1–E5；一轮 permission |
| **C9 欠费不建箱** | 余额 ≤0 点继续 | 402；Broker 调用 0 次 |
| **C10 Gateway 纯洁** | 抓包 / 日志 | 事件未译 UIMessage；无沙箱直连 |

---

## 10. 验收报告模板（切流前必交）

```text
标题：Agent-in-Sandbox / OpenCode / 脱 Next 验收报告
日期 / 提交 SHA / 分支：
环境：Daily · 地域 · Provider(ags|…) · pinId · 镜像 digest · App 构建号
规格：general 4C8G10Gi · SANDBOX_MAX_PER_USER=2

§4 工程门禁：命令 × 退出码
§5 I1–I8：逐条 ☐/证据链接（脱敏）
§6 A/R/S/W/C/B/X：逐条 ☐
§7 性能表：P50/P95/P99 或样本不足说明
§9 C1–C10：逐条结果
Billing 子集：已另附或指向计费文 §11 证据编号
回滚：拨回旧 pin 镜像 /（过渡期）legacy 开关说明 / Compose 上一版镜像
遗留问题：
是否批准 Daily 切流：________  签字：________
是否批准生产发布（另附 P1–P4）：________
```

**未提交本报告 + 未勾齐 I7/X 清理项，不得宣称改造完成，不得对生产切流。**

---

## 11. 一句话签收标准

> 用户用 Cookie 登录后，在 Vite SPA 工作区点「继续对话」，控制面在 Billing 资格与配额通过后经 Broker 拉起 **同 pin** 的 OpenCode 沙箱；官方 App 经同源 Gateway 完成流式、工具与 permission；浏览器看不到沙箱地址与密码；对话以 COS 为唯一回显权威；毁沙箱或换浏览器仍能打开已同步历史；第 3 台沙箱 429、欠费 402 且不建箱；生产流量不再经过 Next 业务入口，仓库无 `plugins/` 与 legacy Agent 主路径。

---

## 12. 签收栏

| 项 | 结果 | 日期 | 签字 |
|----|------|------|------|
| 工程门禁 §4 | ☐ | | |
| 联调 I1–I8 | ☐ | | |
| 功能出门条 §6 | ☐ | | |
| 性能 §7 | ☐ | | |
| Case C1–C10 | ☐ | | |
| 计费文 Daily 主路径（并行） | ☐ | | |
| I7 退役 / 脱 Next | ☐ | | |
| Daily 切流批准 | ☐ | | |
| 生产发布批准（另单） | ☐ | | |

---

**文档结束。** 实现与冲突解释以 Runtime 改造需求 + Sandbox 需求为准；Credit 产品规则以计费总验收为准；本文负责「能不能宣布这版架构可切流」。
