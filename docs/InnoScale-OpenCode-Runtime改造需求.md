# InnoScale OpenCode Runtime 改造需求

> **地位**：需求稿（设计意图与波次合同）。**现行实现拓扑以 [架构.md](./架构.md) 为准**（`web` + `api` + gateway，无 Next 业务容器）；出门条以 [Agent-in-Sandbox与OpenCode脱Next总验收.md](./Agent-in-Sandbox与OpenCode脱Next总验收.md) 为准。  
> **已定方案**：沙箱内跑版本化的 OpenCode Runtime；**控制面**（Xinping-Liu）自建 API/Gateway/L1·L3/Relay；**前端**（suencgo）用 React 写页面并嵌入官方 App；**沙箱分配**（Xiao-Youth）做 Broker/配额/AGS·CVM；**Runtime**（uanu2002）做 OpenCode 镜像与 pin。线协议经 Gateway，浏览器不直连沙箱。  
> **四人分工**：定义与边界见 §4；一次请求如何串起来见 §5；**工程选型与开干合同（已定）见 §6**；交付波次从 **波次 1** 起（无波次 0）见 §7。  

> **源码**：OpenCode 完整源码留存在 `resource/opencode/`，按 pin 迭代，runtime 镜像从该树构建。业务代码禁止 `import` 该树。  
> **目录**：改造后 **删除仓库 `plugins/`**。不新建 OpenCode plugin 包，也不把现有自研 tools 硬适配进 plugin。  
> **会话持久化（硬约束）**：**腾讯云 COS 仍是 Agent 会话列表与消息回显的唯一产品权威（L1）**。沙箱内 OpenCode 的 SQLite 只是执行期投影（L2），**不得**替代 COS，也不得在沙箱销毁后成为「找不到对话」的借口。现有 Agent History / 换浏览器回显能力必须保留。  
> **协作**：沙箱生命周期、配额、L0–L3 以 [InnoScale-Sandbox弹性扩容需求.md](./InnoScale-Sandbox弹性扩容需求.md) 为准。冲突时：沙箱配额与实例生命周期听 Sandbox 文；执行引擎、流协议、源码寄存、脱 Next、`plugins/` 删除听本文。  
> **边界**：Billing 只输出余额/资格。不依赖自建 Kubernetes / `K8S_*`。产品名 InnoScale（`innoscale`）。

---

## 1. 改造前 / 改造后

这一节是状态合同。后文细节不得与本表矛盾。

### 1.1 总览

| 维度 | 改造前 | 改造后 |
|------|--------|--------|
| 进程形态 | 一个 Next.js 单体容器：页面、鉴权、agent loop、工具执行同进程 | **`apps/api`（Fastify）** + **`apps/web`（Vite 静态前端）** + **每活跃会话一台沙箱**，沙箱内一个 OpenCode 进程 |
| Agent 执行 | `POST /api/agent` 里 AI SDK `streamText`，寿命绑在该 HTTP 请求 | OpenCode：`prompt` 入队即返回；按会话 fiber 执行；可 interrupt / claim 恢复 |
| 线协议 | Vercel AI SDK **UIMessage** chunk 流（`toUIMessageStreamResponse`） | **OpenCode HTTP + SSE Event**（`message.part.*`、`session.status`、`permission.*` 等），经 Gateway |
| Agent UI | React：`useChat`、`agent-panel`、`agent-message`、`tool-call-block`、`AgentStreamManager` | **官方 Solid `@opencode/app`** 嵌进 React 前端槽位；聊天气泡/工具/permission 不再自研。见 §6.3.1 |
| 工具 | 自研 `createAgentTools`（file/shell/search/k8s/research-exec/mcp）+ `execInWorkspace` 同盘 | **只用 OpenCode 内置工具**（及 OpenCode 自己的 MCP/skill 配置）。不移植自研 tool 表，不建 plugin 包 |
| `plugins/` | 存在：`plugins/innoscale-cli` | **整目录删除**。不新增 `opencode-innoscale`，也不设计终端替代 |
| 对话权威 L1 | COS Agent History（按 `ownerUserId` 前缀；rail 列表 + 换浏览器回显） | **仍是 COS**，同一套产品语义。写入形状从 `UIMessage[]` 改为 OpenCode message/part 快照；旧 UIMessage **只读兼容**。rail / 冷打开 / 换浏览器 **只认 COS** |
| 运行时 L2 | 无独立运行时库 | 沙箱内 OpenCode **自带** SQLite：只服务该沙箱里正在跑的执行与崩溃恢复。沙箱销毁前必须导出进 checkpoint，并已把可见对话同步到 L1 |
| 记忆 L3 | notes / kairos **未注入**主循环 | Memory Store 每轮注入（控制面组装进会话上下文）；禁止用 notes 冒充 |
| 鉴权 | `next/headers` 读 `INNOSCALE_session*` | 控制面解析同一套 cookie；Gateway→Runtime 用短时 ticket。用户不持有 OpenCode 密码 |
| 模型密钥 | 应用进程环境变量 | 只在控制面 LLM Relay；沙箱只有短时中继凭证 |
| Deep Research | 进程内 `runManager` Map | 编排仍在控制面 + MySQL；执行调用同一 Gateway；running 状态可持久化，不靠进程内 Map |
| OpenCode 源码 | 无 | `resource/opencode/upstream/<pinId>/` 完整树 + `pins/active.json` + 可重放 patches |
| 部署入口 | Next standalone，`next start` | `apps/api` 镜像 + `apps/web` 静态 + `innoscale-opencode-runtime:<pinId>`；生产入口无 Next |

### 1.2 拓扑

**改造前**

```text
浏览器
  │  INNOSCALE_session*
  ▼
Nginx → Next 单体
          ├─ /api/agent          streamText + UIMessage
          ├─ createAgentTools    execInWorkspace（同盘）
          ├─ 对话 JSON ─────────► COS（UIMessage[]）
          ├─ DR runManager       进程内存
          └─ React useChat
```

**改造后**

```text
浏览器
  │  INNOSCALE_session*（只到控制面）
  ▼
Nginx
  ├─ /auth/*  → Keycloak
  ├─ /api/*   → 控制面 API
  └─ /*       → 前端（React）+ 嵌入的官方 OpenCode App
         │
         ▼
控制面
  ├─ Auth / workspace / Billing 门闩
  ├─ L1 COS、L3 Memory、L2 checkpoint 索引
  ├─ Sandbox Broker → AGS / CVM（每会话一台，限免 ≤2/用户）
  ├─ LLM Relay（平台密钥只在这里）
  ├─ DR 编排 → MySQL
  └─ Agent Gateway
        │  Runtime Ticket；代理 OpenCode HTTP/SSE
        │  浏览器看不到沙箱地址和 OpenCode 密码
        ▼
     沙箱
        ├─ L0 工作区挂载
        └─ OpenCode Runtime（镜像来自 resource/opencode 的 active pin）
              ├─ 内置工具 / permission / 官方 MCP·skill 配置
              ├─ SQLite（仅 L2 执行投影，不是产品回显源）
              └─ 模型请求只打控制面 Relay
```

仓库里 **没有 `plugins/`**。  
**产品回显路径不变**：rail / 换设备打开会话 → 控制面 L1 API → **COS**。SQLite 不出现在这条链上。

### 1.3 代码与目录

| 路径 / 能力 | 改造前 | 改造后 |
|-------------|--------|--------|
| `src/app/api/agent/**` | Agent loop | **删除** |
| `src/lib/ai/tools/**`、`tool-names.ts` | 自研工具注册 | **删除**（不迁到 plugin） |
| `src/lib/utils/shell.ts` 的 `execInWorkspace` 作为 Agent 执行面 | 同盘 exec | Agent 不再调用；执行在沙箱内 OpenCode |
| `src/components/agent/agent-panel.tsx` 等 + `useChat` | Agent 主 UI | **删除主路径**；前端只留会话列表、配额、嵌入槽 |
| `src/lib/agent/agent-stream-manager.ts` | UIMessage tee | **删除** |
| `src/lib/agent/agent-history-client.ts` | 读写 UIMessage[] | 改为读写 OpenCode 快照；旧数据只读 |
| `plugins/` | 存在（仅不成熟的终端 CLI） | **删除整个目录**；不创建替代包 |
| `package.json` 的 `bin.innoscale` | 指向该 CLI | **删除**该 bin。本改造不提供终端入口 |
| `resource/opencode/` | 不存在 | **新增**：完整上游源码 + pin + patches |
| `apps/api` | 不存在 | **控制面**：Fastify + Node 24（见 §6.2） |
| `apps/web` | 不存在 | **前端**：Vite + React 19（见 §6.2） |
| Next.js 应用入口 | 生产唯一 Node 入口 | **退出生产**；过渡期可并存，I7 后移除 |

### 1.4 明确删除、不做适配

下列能力改造前存在，改造后 **不保留、不包装成 OpenCode plugin、不另建目录硬搬**：

| 删除项 | 原因 |
|--------|------|
| 终端 CLI（`plugins/innoscale-cli`、`bin.innoscale`） | 能力不成熟。本改造不设计、不保留、也不改接官方 OpenCode CLI |
| 自研 tool 实现（论文搜索、k8s、research-exec 等） | 与 OpenCode 内置工具不是同一合同。硬做成 plugin 会多出一个本仓不需要的扩展包，本阶段不做 |
| UIMessage 线协议与 `toUIMessageStreamResponse` | 表达不了 permission、断线续订、按会话执行 |
| 进程内 `runManager` 作为执行权威 | 多副本会丢状态 |
| 浏览器直连沙箱 OpenCode 端口 | 租户隔离与密钥边界 |

OpenCode **上游自带**的 plugin / MCP / skill 机制留在 vendor 树里，供官方运行时使用。本仓 **不新增** 业务 plugin 目录去适配它们。

### 1.5 用户可见变化

| 场景 | 改造前 | 改造后 |
|------|--------|--------|
| 打开 Agent | React 聊天气泡 + AI SDK 工具卡片 | 前端里嵌入官方 OpenCode 界面（流式、工具、diff、permission 与上游一致） |
| 发消息 | 请求挂起直到本轮流结束或断开 | 受理即返回；界面跟 SSE；刷新靠 sync + 续订 |
| 工具审批 | 高危工具靠 `allowHighRisk` 门闩，无标准 ask UI | OpenCode permission：once / always / reject；控制面仍可强制 deny |
| 第 3 个并发 Agent | 无沙箱配额（与编排抢同一台机器） | **429**，限免最多 2 台沙箱 |
| 杀进程 / 关沙箱 | 进行中的轮次可能丢；已写入 COS 的仍能回显 | **已同步到 COS 的对话必须仍能在 rail 打开回显**；未同步完的回合标 failed；有 L2 checkpoint 时可恢复执行现场 |
| 换浏览器 / 清 localStorage | 靠 COS Agent History 回显 | **仍靠 COS**；禁止改成「必须同一台沙箱里的 SQLite 才有历史」 |

---

## 2. 目标与非目标

### 2.1 目标

1. OpenCode 是唯一交互 Agent 执行引擎。  
2. 控制面与前端脱 Next。  
3. 每个活跃 Agent 会话一台沙箱、一个 OpenCode 进程；配额与 [Sandbox 需求](./InnoScale-Sandbox弹性扩容需求.md) 一致。  
4. 完整源码在 `resource/opencode/`，可 pin、可升级、可回滚。  
5. Agent 交互组件定为官方 `@opencode/app`（Solid）+ `@opencode/ui`；InnoScale 前端（React）只做壳与嵌入，不自研聊天气泡。见 §6.3.1。  
6. 线协议是 OpenCode 原生 HTTP/SSE；Gateway 原样转发，不译成 UIMessage。  
7. 删除 `plugins/`，不新增 plugin 包。  
8. L3 每轮注入。DR 编排留在控制面，执行走 Gateway。  
9. **保留 COS Agent History**：会话列表与换浏览器回显能力不降级；SQLite 不得替代 L1。  
10. §8 验收通过后才可 daily 切流。

### 2.2 非目标

| 不做 | 说明 |
|------|------|
| 用 OpenCode 换掉整个前端 | workspace、计费、DR、论文仍是 InnoScale 前端 |
| 运营 OpenCode 官网或对外发布 OpenCode | 只 vendor 源码、构建 runtime 与 App |
| 一个 OpenCode 进程服务所有用户 | 禁止 |
| 用 OpenCode 密码当用户登录 | 用户只走 Keycloak / `INNOSCALE_session*` |
| 用 permission 代替 OS 隔离 | 隔离靠沙箱 |
| 终端 CLI | 不成熟，本改造不交付。不保留 `innoscale` 命令，也不接入官方 OpenCode CLI |
| 把自研 tools 收成 plugin 再迁 | 见 §1.4，直接删除 |
| 把 RAG `/api/chat`、论文笔记迁进 OpenCode | 另开需求 |
| 在线支付 / Windows 沙箱 | 同 Sandbox 文 |

### 2.3 与 Sandbox 文「LLM 不进 sandbox」的关系

模型 **请求可以由沙箱内 OpenCode 发出**，但必须打控制面 Relay。平台主密钥不进沙箱。浏览器只连 Gateway。会话映射（`productSessionId` ↔ `sandboxId` ↔ `opencodeSessionId`）与 L1/L3 在控制面。

验收：浏览器抓包看不到沙箱 OpenCode 地址或密码；沙箱环境里没有长期平台 `*_API_KEY`（短 TTL 中继凭证除外）。

---

## 3. 术语（只解释词，不派活）

| 术语 | 定义 |
|------|------|
| **控制面** | **Xinping-Liu** 负责的后端 API 进程：鉴权、Gateway、Relay、L1 写入 COS、Billing 资格判断。**不含**页面渲染，也**不含**起沙箱机器 |
| **前端** | **suencgo** 负责的页面：登录后的 workspace、会话 rail、嵌入官方 App 的槽位、429/计费提示。**不含**聊天气泡自研渲染 |
| **Runtime** | **uanu2002** 负责的 OpenCode 引擎制品：某 pin 的源码、runtime 镜像、同 pin 的官方 App 构建物 |
| **沙箱分配** | **Xiao-Youth** 负责的 Broker：按会话要机器、挂盘、配额、pause/checkpoint/release；把 Runtime 镜像跑起来并交出内网地址 |
| **Pin** | 钉死的某一版 OpenCode（如 `v2.4.2`）。新沙箱默认用 `active.json`；已创建沙箱沿用创建时记下的 pin |
| **Agent Gateway** | 控制面里的代理：浏览器只打这里；它拿 Ticket 去打沙箱里的 OpenCode |
| **L1** | COS 上的 Agent History，产品回显唯一权威 |
| **L2** | 沙箱内 OpenCode SQLite + checkpoint，只服务执行现场 |
| **L3** | 可注入的 Agent Memory |

---

## 4. 四条主线：各自是什么、管什么、不管什么

本章只定义分工。波次里「做到哪一步」见 §7。四人日常 **不改对方主目录**。

### 4.1 一张总图

```text
用户浏览器
    │
    ▼
【前端 · suencgo】
  登录态展示 · workspace · 会话 rail · 嵌入官方 App · 429/计费文案
    │ 只打控制面 /api（带 cookie）
    ▼
【控制面 · Xinping-Liu】
  鉴权 · Billing 资格 · 会话映射 · Gateway 代理 · Relay · 写 COS(L1) · L3 注入
    │ 资格通过后才调 Broker
    ▼
【沙箱分配 · Xiao-Youth】
  ensure/pause/checkpoint/restore/release · 配额≤2 · AGS/CVM · 挂 L0
    │ 返回 sandboxId + 内网 endpoint
    ▼
【Runtime · uanu2002 的镜像】跑在 Xiao-Youth 要到的机器里
  opencode serve · 内置工具 · 官方 App 同源 pin · SQLite(L2)
```

### 4.2 uanu2002 · Runtime

**是什么**：把上游 OpenCode **某一 pin** 的完整源码放进 `resource/opencode/`，打出「沙箱里跑的 runtime 镜像」和「前端里嵌的官方 App」，并保证两者协议一致。

| | 内容 |
|--|------|
| **管** | pin / patches / 镜像 Dockerfile / App 构建 / 升 pin 剧本 / 引擎内工具能否在镜像里跑通 |
| **不管** | 不调云 API 建 AGS/CVM；不写 Gateway；不写前端；不写 COS 业务读写 |
| **改造前** | 仓库没有 OpenCode 源码；Agent 跑在 Next 进程里的 AI SDK |
| **改造后** | `resource/opencode/upstream/<pinId>/` 完整树；`innoscale-opencode-runtime:<pinId>`；同 pin 的 `@opencode/app` 静态产物；业务代码禁止 `import` upstream |

源码目录合同：

```text
resource/opencode/
  pins/active.json
  pins/history.jsonl
  upstream/<pinId>/
  patches/<pinId>/
  overlays/
```

完整源码必须进库（或本组织可控的 submodule）。`active.json` 至少含：`pinId`、`upstreamTag`、`upstreamCommit`、`runtimeImageTag`、`patchesSeries`。升 pin：新目录 → 重放 patches → 构建镜像+App → 冒烟 → 改 active；旧沙箱不热升级。

### 4.3 Xinping-Liu · 控制面

**是什么**：用户浏览器唯一信任的后端。负责「这个人能不能用、会话记在哪、怎么把请求转到某台沙箱里的 OpenCode、模型密钥怎么中继、对话怎么写回 COS」。

| | 内容 |
|--|------|
| **管** | 脱 Next 的 API；`INNOSCALE_session*` → AuthContext；Agent Gateway；Runtime Ticket；产品会话映射表；LLM Relay；**L1 写入/读取 COS**；Billing **资格**（ensure 之前）；DR 编排调 Gateway；L3 注入 |
| **不管** | 不 `ensure` 云实例、不数活跃沙箱台数（那是 Xiao-Youth）；不渲染官方 App；不维护 `resource/opencode` |
| **改造前** | Next App Router：`/api/agent` 里 `streamText`；`next/headers` 读 cookie；对话经现有 Agent History 写 COS（UIMessage）；工具同盘 `execInWorkspace` |
| **改造后** | **`apps/api`**：Fastify 5（Node 24+），见 §6.2；Gateway 代理 OpenCode HTTP/SSE；idle/离开前写 COS 快照；旧 UIMessage 只读；密钥只在 Relay |

Gateway 必须做的五件事：校验 cookie 与 workspace → 解析到 `sandboxId`/`opencodeSessionId` → 附 Ticket 转发 → 支持 `after`/`cursor` 续订 → 转发 permission reply。禁止再把正式协议译成 UIMessage。

会话映射（MySQL，禁止只放内存）至少含：`productSessionId`、`workspaceId`、`ownerUserId`、`sandboxId`、`opencodeSessionId`、`runtimePin`、`l2CheckpointKey`、`state`。

### 4.4 suencgo · 前端

**是什么**：用户看得见的 InnoScale 页面。管「进哪个 workspace、哪个会话、App 嵌在哪、配额/计费怎么提示」；**不管** OpenCode 内部怎么画 token 和工具卡片。

| | 内容 |
|--|------|
| **管** | 前端迁出 Next；会话 rail；嵌入槽；加载与 Runtime **同 pin** 的官方 App；E1–E5；429/Billing 文案；冷打开时用 **COS** 列会话/回显入口；删除 `useChat` 主路径 |
| **不管** | 不实现 Gateway/Broker；不自己起 OpenCode；不自研一套聊天渲染替代官方 App |
| **改造前** | App Router 页面 + `agent-panel` + `useChat` + `AgentStreamManager` + 自研 tool 卡片 |
| **改造后** | **`apps/web`**：Vite + React 19 + React Router + Tailwind 4，见 §6.3；列表 + 嵌入槽；槽内挂载与 runtime **同 pin** 的官方 **Solid** `@opencode/app`（交互选型见 §6.3.1）；`ServerConnection` = **控制面 Gateway** |

嵌入验收（整条链路最终都要满足；细则见 §6.3.1）：

| ID | 条件 |
|----|------|
| E1 | Keycloak 用户打开会话时，不出现 OpenCode 密码登录页 |
| E2 | 流式 / permission / 打断与该 pin 官方 App 一致 |
| E3 | 前端能展示配额 429 与 Billing 拒绝 |
| E4 | 升 pin 时 App 与 runtime 一起换，有冒烟 |
| E5 | 跨租户会话/directory 会被 Gateway 拒绝（前端有失败态） |

### 4.5 Xiao-Youth · 沙箱分配

**是什么**：执行世界的「要机器、挂盘、限流、回收」。合同细节以 [Sandbox 需求](./InnoScale-Sandbox弹性扩容需求.md) 为准；本文只钉它和另外三条线怎么接。

| | 内容 |
|--|------|
| **管** | `ensure / pause / checkpoint / restore / release`；Provider `ags`（默认）与 `cvm`（同接口）；规格 general 4C/8Gi/10Gi；**每用户活跃 ≤2，第 3 次 429**；L0 挂载；空闲 TTL；`sandbox_events`；把 uanu2002 的镜像跑进实例并返回内网 endpoint |
| **不管** | 不代理 OpenCode HTTP；不写 L1 对话正文；不嵌 UI；**禁止** Billing 来创建/销毁沙箱；不读 Billing 表 |
| **改造前** | 没有 Broker；Agent 工具在应用机 `execInWorkspace` |
| **改造后** | 每活跃 Agent 会话一台沙箱；控制面只拿 endpoint；回收前 checkpoint（L2）；对话回显仍靠 Xinping-Liu 写的 COS |

### 4.6 四条线之间的硬边界（避免抢活）

| 问题 | 谁拍板 |
|------|--------|
| 用户登录了吗？Billing 资格够不够？ | Xinping-Liu（不够则 **不调用** Xiao-Youth） |
| 还能不能再开一台？选 AGS 还是 CVM？ | Xiao-Youth（超限直接 429） |
| OpenCode 听哪个端口、哪份镜像？ | Xiao-Youth 拉起 uanu2002 的镜像后告诉 Xinping-Liu |
| 浏览器连谁？ | 只连前端 → 控制面 Gateway |
| 聊天记录在哪？ | Xinping-Liu → COS（L1）。SQLite 不是回显源 |
| 官方 App 哪一版？ | 与 uanu2002 当前（或会话记录的）pin 一致，由 suencgo 加载 |

### 4.7 共享持久化（四人都要遵守）

**SQLite 是引擎账本，COS 是产品回显。** 详情与事件表见下；验收以换浏览器 / 毁沙箱后 rail 仍能打开为准。

```text
执行中：OpenCode 写 SQLite → 回合 idle/离开/销毁前 Xinping-Liu 导出可见内容 → COS
冷打开：rail 只读 COS；若还要继续干 → Xiao-Youth ensure → 用 L1（+可选 L2 checkpoint）恢复
```

| 事件 | COS（L1） | SQLite/checkpoint（L2） |
|------|-----------|-------------------------|
| idle | 必须已同步 | 可留在沙箱 |
| terminate | 先同步 | 先导出再销毁 |
| 换浏览器 | 只读 COS | 不参与 |

---

## 5. 一次请求怎么串起来（读完应能口述）

```text
1. suencgo：用户点「新会话 / 发送」
2. Xinping-Liu：校验 cookie + Billing 资格
3. Xiao-Youth：ensureSandbox → 起/复用实例，跑 uanu2002 镜像，返回 endpoint
4. Xinping-Liu：写映射；签发 Ticket；Gateway 把 OpenCode 流量代理出去
5. suencgo：嵌入官方 App，ServerConnection = Gateway
6. 沙箱内 OpenCode：工具落在 L0；模型请求打 Xinping-Liu 的 Relay
7. idle：Xinping-Liu 把 transcript 写入 COS；必要时 Xiao-Youth checkpoint
8. 用户改天换浏览器：suencgo rail → Xinping-Liu 读 COS → 回显（不要求旧沙箱还在）
```

Deep Research：编排仍在 Xinping-Liu + MySQL；要跑命令/文件时走同一 Gateway；删除进程内 `runManager` 权威。

---

## 6. 工程选型与开干合同（已定）

不再并列备选。同学按本节建目录即可开工，不必再开「用什么框架」的讨论。接口形状以本节为准，在实现 PR 里落地，**不单开一个只交空目录和合同的波次**。

### 6.1 仓库怎么摆

| 项 | 决定 |
|----|------|
| 包管理器 | **npm**。禁止把 pnpm / yarn 当作本仓入口 |
| Node | **`>=24`**（与根 `package.json` `engines` 一致） |
| 语言 | **TypeScript**。`apps/api`、`apps/web` 各自 `tsconfig.json`，`strict` |
| 测试 | **Vitest**（与现仓一致） |
| 工作区 | **不**把根目录改成 npm workspaces。根目录仍是现有 Next 应用，直到 I7 删除。新应用各自 `package.json`，用 `npm --prefix apps/api`、`npm --prefix apps/web` |
| 控制面目录 | **`apps/api`**（Xinping-Liu）。Broker 子目录 **`apps/api/src/broker/`**（Xiao-Youth，只改这里） |
| 前端目录 | **`apps/web`**（suencgo，只改这里） |
| Runtime | **`resource/opencode/`**（uanu2002）。`apps/*` **禁止** `import` 该树的服务端源码 |

过渡期控制面 **复用** 现有 `src/lib/db`、`src/lib/storage`、`src/lib/auth` 里不依赖 `next/*` 的函数（COS、会话校验、schema）。cookie 从 Fastify 的 `request` 读取。若现函数绑了 `next/headers`，抽一层纯函数，**不重写** Keycloak / 会话表 / COS 客户端。`apps/api` **禁止** `import 'next'` 或 `next/*`。

### 6.2 控制面（Xinping-Liu）— 已定栈

| 项 | 决定 |
|----|------|
| 框架 | **Fastify 5**。直接跑在 Node `http` 上。不用 Hono，不再做一个 Next route |
| 运行 | 开发：`tsx watch src/index.ts`。生产：`node dist/index.js`，单独镜像，不进 Next standalone |
| 日志与关闭 | 用 Fastify 自带 logger；进程退出走 `app.close()` |
| 校验 | **zod**（与现仓一致） |
| 数据库 | 继续 **Drizzle + 现有 MySQL**。新表写在现有 `src/lib/db/schema.ts` + `drizzle/`，不另起 ORM |
| 开发端口 | **8787** |
| 健康检查 | `GET /health` → 200 `{ "ok": true }` |
| Agent Gateway | **`/api/opencode/*`** 原样代理沙箱内 OpenCode 的 HTTP/SSE（校验 cookie、附 Ticket）。SSE 用 Node 流写到 `reply.raw`（或 `reply.hijack()`），保持长连接。禁止把这条流译成 UIMessage |
| 其它产品 API | workspace / 会话列表 / Billing 资格查询放在 `/api/*`，路径在实现时与现网能兼容的尽量保留；**新代码写在 `apps/api`，不往 `src/app/api` 加 Agent 能力** |

进程内调用 Broker（`src/broker`），**不**再为 Broker 起第二个 HTTP 服务。Gateway 在 Billing 资格通过之后才调用 `ensure`。

### 6.3 前端（suencgo）— 已定栈

| 项 | 决定 |
|----|------|
| 构建 | **Vite** SPA。不用 Next、不用 SSR 框架、不用 App Router |
| 产品页 UI | **React 19**（与根仓 `react@19.2` 对齐）+ **React Router** + **Tailwind CSS 4**（与现仓一致） |
| 开发端口 | **5173**（`vite`，`/api` 代理到 `http://127.0.0.1:8787`） |
| 生产 | `vite build` 静态目录，由 Nginx 托管。`/api` 反代到控制面，`/` 走前端静态文件 |
| 路由 | 至少：`/login` 跳转现有 Keycloak 流程；`/workspace/:id` 为前端页（rail + 嵌入槽） |
| 嵌入槽 | 路由页上固定容器 `id="opencode-slot"`；Agent 交互区只在这个节点里挂官方 App |

前端可以继续用现有设计令牌/Tailwind 写法，但页面文件放在 `apps/web`，不在 `src/app` 里加新的 Agent 页。

### 6.3.1 OpenCode App 交互组件选型（已定）

| 项 | 决定 |
|----|------|
| Agent 交互组件 | **只用官方 `@opencode/app` + `@opencode/ui`**（上游为 **SolidJS**）。流式回复、工具卡片、diff、permission once/always/reject、打断，全部走官方实现 |
| 与前端栈关系 | InnoScale **前端是 React**；官方 App **是 Solid**。这是刻意分层：React 管租户壳，Solid 管 Agent 交互。**禁止**为了「统一成 React」去自研一套气泡/工具 UI |
| 不做 | 不复活 `agent-panel` / `useChat` / `tool-call-block`；不用 AI SDK UI 组件冒充 OpenCode；不 fork 出一套 InnoScale 聊天气泡 |
| 构建物 | 与 runtime **同 pin**：uanu2002 产出 `resource/opencode/dist-app/<pinId>/`（或上游包构建等价物）。升 pin 时 App 与镜像一起换 |
| 嵌入方式 | **同页 DOM 挂载**：React 页只提供 `#opencode-slot`；槽内用 Solid `render` 挂该 pin 的 `AppInterface`（或上游等价入口）。**禁止 iframe 指向沙箱** |
| 可选兜底 | 若同页 Solid/React 共存阻塞交付，允许改为 **同源 iframe** 加载 `/opencode-app/<pinId>/` 静态页；iframe 内仍只连 Gateway。默认仍优先同页挂载 |
| 连接 | 传入 `ServerConnection`：`type: "http"`，`http.url` = 同源 **`/api/opencode`**（经控制面原样代理原生 SSE）。**禁止**把沙箱内网地址或 OpenCode 密码登录页暴露给用户 |
| 鉴权 | 用控制面 cookie + Gateway Ticket；用户侧不出现官方 App 的 server password / pair 登录墙（验收 E1） |
| 线协议 | 官方 App **直接消费 OpenCode 原生 HTTP/SSE**（`message.part.*`、`session.status`、`permission.*`）。控制面不翻译成 UIMessage；前端也不包一层自研事件模型 |

**分工一句话**：suencgo 负责把官方 App 嵌进 `#opencode-slot` 并指到 Gateway；uanu2002 负责同 pin 的 App 构建物；Xinping-Liu 保证 Gateway 原样转发；谁都不重做聊天交互组件。

### 6.4 四人接口合同（随波次 1 的 PR 落地，不单独排期）

1. Gateway：浏览器只访问同源 `/api/opencode/*`；控制面按 OpenCode HTTP/SSE 转发。  
2. Runtime Ticket：字段含 `sandboxId`、`opencodeSessionId`、`userId`、`exp`；短 TTL；可吊销。  
3. 会话映射（MySQL）：`productSessionId`、`workspaceId`、`ownerUserId`、`sandboxId`、`opencodeSessionId`、`runtimePin`、`l2CheckpointKey`、`state`。  
4. COS L1：新写入为 OpenCode message/part 快照；旧 UIMessage **只读**。  
5. Broker（`apps/api/src/broker`）：`ensure` / `release` / `checkpoint` / `restore`；同用户第 3 次 **429**。  
6. 镜像：tag `innoscale-opencode-runtime:<pinId>`；入口命令与监听地址写在该 pin 的说明里；Xiao-Youth 只按该说明拉起。  
7. 开关：`AGENT_RUNTIME=legacy|opencode`。I4 前默认 `legacy`；I7 后删除 `legacy`。

---

## 7. 交付波次（环环相扣）

从 **波次 1** 开始。没有「只交空目录和合同」的波次 0。栈和接口以 §6 为准，第一波就要跑起来。

四人并行。每个波次都按同一模板写清：**本波次结束时四条线各自长什么样 → 联调怎么验 → 期望效果 → 典型测试场景**。未过门禁不得宣称本波完成。

```text
波次 1 各线自测 → I1 I2 I3 I8
波次 2 真链路竖切 → I4
波次 3 回显/配额/恢复 → I5 I6
波次 4 退役切流 → I7
```

### 7.1 波次 1 — 各线自测（可 mock，强并行）

#### 改造前 → 本波次后

| 线 | 改造前 | 本波次后 |
|----|--------|----------|
| uanu2002 | 只有源码树 | `docker run` 镜像后，用 curl/官方客户端能完成一轮内置 shell 或读文件；升 pin 脚本初版 |
| Xinping-Liu | 无 Gateway | cookie→Ticket→代理（目标可以是 uanu2002 裸容器或 mock Runtime）；Relay 最小可用；映射能落库 |
| suencgo | 旧 useChat 主路径 | 能 Keycloak 登录；rail **仍可读现有 COS UIMessage**；嵌入槽能挂 mock App 或静态 App；有 `AGENT_RUNTIME` 开关入口 |
| Xiao-Youth | 无分配 | 本地 Provider：按会话起停 **uanu2002 镜像**、挂目录、返回内网地址；同一 user 第 3 次 ensure → 429；release 后名额恢复。可不接 AGS |

#### 联调门禁（可两两约，全部通过才能进波次 2）

| ID | 谁 | 怎么验 | 期望效果 |
|----|----|--------|----------|
| **I1** | uanu2002 ↔ Xinping-Liu | Gateway 打到一台真 OpenCode：prompt 受理；SSE 出现 `message.part.*`；permission ask/reply 至少一次 | 证明「控制面代理」和「Runtime 协议」咬合 |
| **I2** | Xinping-Liu ↔ suencgo | 真 cookie 调控制面：建映射；前端拿到可嵌入的 Gateway 基址；E1 在 mock/真链路上先过一版（无 OpenCode 密码页） | 证明前端只信控制面，不直连沙箱 |
| **I3** | uanu2002 ↔ suencgo | 前端加载的 App 构建物 pinId = 镜像 pinId | 避免界面协议和引擎不是一版 |
| **I8** | Xiao-Youth ↔ Xinping-Liu ↔ uanu2002 | Xinping-Liu **不**自己 docker run；只调 Xiao-Youth `ensure`；Xiao-Youth 拉起镜像把 endpoint 交给控制面；release 后进程消失 | 证明以后竖切只能经 Broker |

#### 典型测试场景

1. **I1**：用 fixture cookie curl Gateway → 看到流式 part；触发一次需审批的操作 → once。  
2. **I2**：浏览器打开前端并登录 → 网络面板只有控制面域名 → 嵌入槽出现内容且无密码墙。  
3. **I3**：前端角标或约好的 debug 字段显示 pin，与 `active.json` / 镜像 tag 一致。  
4. **I8**：连续 ensure 两台成功；第三台 429；release 一台后再 ensure 成功；`docker ps`/进程列表与名额一致。  
5. **各线自评**：uanu2002 单独演示 shell；Xinping-Liu 无 UI curl 通；suencgo 无真 Runtime 也能靠 mock 打开前端；Xiao-Youth 单独演示 429。

---

### 7.2 波次 2 — 真链路竖切（主战场）

#### 改造前 → 本波次后

| 线 | 改造前（相对用户） | 本波次后 |
|----|--------------------|----------|
| 整链 | 浏览器 → Next `/api/agent` → 同盘工具 | 浏览器 → **suencgo 前端** → **Xinping-Liu Gateway** → **Xiao-Youth 实例** → **uanu2002 OpenCode** → **Xinping-Liu Relay** |
| uanu2002 | 手工 docker 演示 | 镜像只跑在 Xiao-Youth 要的机器里；工作目录是挂上的 L0 |
| Xinping-Liu | 代理演示 | 真代理 + Relay；**idle 后 transcript 写入 COS（新快照形状）**；旧 UIMessage 仍可读 |
| suencgo | 嵌入 mock | 嵌真官方 App（冲 E1–E5）；rail 打开历史走 COS；新路径不再依赖 `useChat`（legacy 开关可回滚） |
| Xiao-Youth | 本地 Provider 演示 | **竖切唯一入口**：ensure/release；禁止竖切时 uanu2002 手工起容器 |

#### 联调门禁 I4（四人必须同时）

按下面故事走通一遍，全部勾上才算过：

1. 登录 → 打开 workspace → 新建 Agent 会话。  
2. Xiao-Youth ensure 成功之后，才出现流式回复；触发一次 shell 或读文件。  
3. 若出现 permission → once 通过。  
4. 回合 idle 后，COS 上能查到该会话快照；suencgo 清 localStorage 后 rail 仍能打开回显。  
5. 浏览器网络面板：**没有** 沙箱 OpenCode 直连。  
6. Xiao-Youth release 后，该会话不再有运行中的 OpenCode 进程。

#### 期望效果

产品主路径可以演示「像正式产品一样聊一轮」；日常联调默认 `AGENT_RUNTIME=opencode`；legacy 仅回滚。

#### 典型测试场景

1. **快乐路径**：新会话提问「列出当前目录」→ 工具结果出现在官方 App → idle → 另一浏览器同账号打开同一会话，内容还在。  
2. **权限路径**：触发需 ask 的操作 → 弹审批 → reject 后再 once。  
3. **释放路径**：release 后立刻再发消息 → 应重新 ensure 或明确失败，不得默默打到已死 endpoint。  
4. **安全路径**：从 DevTools 抄到的内网沙箱地址，浏览器直连应失败或不可达。

---

### 7.3 波次 3 — 回显、配额、恢复（硬约束）

#### 改造前 → 本波次后

| 主题 | 改造前 | 本波次后 | 主责 |
|------|--------|----------|------|
| L1 形状 | COS 里是 UIMessage[] | 新写入为 OpenCode message/part 快照；旧数据只读兼容；rail 能解析两种 | Xinping-Liu；suencgo 改解析；uanu2002 提供导出方法 |
| L2 checkpoint | 无 | 回收前导出；再次 ensure 可恢复执行；**回显仍只读 COS** | Xiao-Youth；uanu2002 说明 SQLite 位置；Xinping-Liu 只存索引；suencgo 显示恢复中/失败 |
| 配额 | 无 | 第 3 台 429，文案在前端 | Xiao-Youth；suencgo 展示；Xinping-Liu **不**自己数台数 |
| Billing 资格 | 未与沙箱联动 | 资格不够时 Xinping-Liu 根本不调 Xiao-Youth | Xinping-Liu |
| AGS/CVM | 仅本地 Provider | 默认 AGS，CVM 同接口回退；uanu2002 镜像两边都能起 | Xiao-Youth |
| L3 | 未注入主循环 | 每轮注入可观测；不写 notes 冒充 | Xinping-Liu |
| 租户隔离 | 同机目录级 | 两用户两实例零串扰 | 四人一起抽检 |

#### 联调门禁

| ID | 怎么验 | 期望效果 |
|----|--------|----------|
| **I5** | Xiao-Youth 销毁实例 → rail 仍能从 COS 打开（F8）；换浏览器 + 清 localStorage（F8b）；有 checkpoint 时再 ensure 能继续执行（与「仅回显」分开勾选） | **聊天不丢**；执行可恢复是加分项但回显不绑 checkpoint |
| **I6** | 同一用户第三台 ensure → 429 文案；Billing 拒绝时 Xiao-Youth API 调用次数为 0；TTL/release 后无孤儿实例 | 配额与钱门闩真生效 |

#### 典型测试场景

1. **毁实例回显**：聊完 idle → 强制 release/销毁 → 只开 rail 打开会话 → 全文仍在。  
2. **换浏览器**：Chrome 聊完 → Edge 无 localStorage 登录同账号 → 列表与内容仍在。  
3. **三开拒绝**：两台 busy → 第三台按钮/请求返回 429，前端文案可读。  
4. **资格拒绝**：mock Billing 无资格 → 控制面日志无 ensure 调用。  
5. **checkpoint 恢复（可选勾选）**：pause/销毁前有 checkpoint → 新实例 ensure → 能接着未完成任务；同时确认没 checkpoint 时回显仍可用。  
6. **双租户**：用户 A/B 各一会话，文件与映射互不可见。

---

### 7.4 波次 4 — 退役与切流

#### 改造前 → 本波次后

| 线 | 改造前残留 | 本波次后 |
|----|------------|----------|
| uanu2002 | 可能多 pin 未演练 | 按剧本升 pin 一次；§8.3 冒烟全绿 |
| Xinping-Liu | legacy `/api/agent`、UIMessage 主路径仍在 | 删除；生产默认 `opencode`；DR running 可持久化 |
| suencgo | `useChat` / stream-manager / 旧面板可能仍在 | 删除主路径；删除 `plugins/` 与 `bin.innoscale`；生产静态入口无 Next |
| Xiao-Youth | 本地 docker Provider 可能仍当默认 | 切流环境 `SANDBOX_PROVIDER=ags`；online 禁止 local_exec |

#### 联调门禁 I7

F1–F11、E1–E5、F8/F8b、F10、一次升 pin；Compose 无 Next 业务入口；仓库无 `plugins/`。

#### 期望效果

daily 可切流；回滚靠旧 pin 镜像 + 文档步骤，而不是靠留下的 AI SDK 主路径。

#### 典型测试场景

1. 生产形态 Compose 起来后，按 I4 快乐路径再走一遍。  
2. 升 pin：新会话用新 pin；旧会话记录仍显示旧 `runtimePin`。  
3. 全仓搜索：无 `toUIMessageStreamResponse` 主路径、无 `plugins/innoscale-cli`、无 `bin.innoscale`。

### 7.5 联调点速查

| ID | 参与 | 出门一句话 |
|----|------|------------|
| I1 | uanu2002 ↔ Xinping-Liu | Gateway 打通真 OpenCode |
| I2 | Xinping-Liu ↔ suencgo | 前端只经控制面嵌入 |
| I3 | uanu2002 ↔ suencgo | App 与镜像同 pin |
| I8 | Xiao-Youth ↔ Xinping-Liu ↔ uanu2002 | 只有 Broker 能起停实例 |
| I4 | 四人 | 真链路 + COS 回显 + release |
| I5 | 四人 | 毁实例 / 换浏览器仍回显 |
| I6 | Xiao-Youth ↔ suencgo（Xinping-Liu 备） | 429 与 Billing 门闩 |
| I7 | 四人 | 退役完成可切流 |

### 7.6 冲突规避

1. 改对方目录必须标 `contract` PR，四人 review。  
2. 改 Gateway/Broker/L1 形状 → 重跑受影响的 I1/I4/I8。  
3. I4 之后演示必须经 Xiao-Youth ensure，禁止竖切靠手工 docker。  
4. 特性开关只有 `AGENT_RUNTIME`；I7 后删 legacy。  

---
## 8. 验收

### 8.1 功能

| ID | 通过标准 |
|----|----------|
| F1 | 登录、workspace、Agent 不依赖 Next 业务 route |
| F2 | `resource/opencode/upstream/<activePin>` 可离线构建 runtime 镜像与官方 App |
| F3 | 按 §4.2 升 pin 剧本完成一次升 pin，history 有记录；旧 pin 沙箱仍可按记录回放 |
| F4 | 两用户两会话文件与事件零串扰 |
| F5 | 沙箱无平台主密钥；浏览器不直连 Runtime |
| F6 | 内置读文件与 shell 成功；仓库中 **不存在** `plugins/`，也没有 InnoScale OpenCode plugin 包 |
| F7 | permission once/always/reject 在官方 App 里闭环；控制面强制 deny 生效 |
| F8 | 杀掉 Runtime / 销毁沙箱后：rail 仍能从 **COS** 打开并回显已同步消息；执行态恢复或明确 failed |
| F8b | 清 localStorage + 换浏览器：同一账号同一工作区仍能列出并打开 COS 中的会话（与改造前 Agent History 同等能力） |
| F9 | L3 每轮注入可观测；不依赖 notes |
| F10 | 第 3 个并发 ensure → 429 |
| F11 | 生产无 Next 入口、无 `/api/agent` UIMessage、无 `plugins/`、无 `bin.innoscale` |
| E1–E5 | §4.4 前端嵌入条件全部满足 |

### 8.2 性能（初值）

| 项 | 目标 |
|----|------|
| 冷 ensure 到 Runtime 就绪 | ≤ 60s，超时要有进度事件 |
| 热 prompt 受理 | ≤ 500ms（不含首 token） |
| 首 token | 记录基线，相对改造前说明差异 |
| Gateway 代理 | 单会话事件不得拖死控制面 |

### 8.3 每次升 pin 的冒烟

1. 构建 `innoscale-opencode-runtime:<pinId>` 与同 pin 的 App。  
2. 模拟沙箱 + Relay + Gateway。  
3. 官方 App 经 Gateway 完成一轮流式回复。  
4. read 与 shell 成功。  
5. interrupt 后状态收敛。  
6. permission ask/reply。  
7. L1 与 checkpoint 非空。  
8. 确认构建物未依赖已删除的 `plugins/`。

### 8.4 切流

提交验收报告：pinId、镜像 digest、F1–F11 与 E1–E5、升 pin 摘要、回滚步骤（拨回旧 pin 镜像 / 切回尚未删除的 legacy，仅过渡期）。未完成 §8 不得上线。

---

## 9. 现状锚点（改造前，供删除对照）

| 区域 | 路径 |
|------|------|
| Agent loop | `src/app/api/agent/route.ts` |
| Tools | `src/lib/ai/tools/**`、`src/lib/ai/tool-names.ts` |
| UIMessage 流 | `src/lib/agent/agent-stream-manager.ts`、`src/components/agent/**` |
| L1 | `src/lib/storage/agent-history.ts` |
| Auth | `src/lib/auth/server.ts`、`ownership.ts` |
| DR | `src/lib/deep-research/**`、`run-manager.ts` |
| 同盘执行 | `src/lib/utils/shell.ts` |

---

**文档结束。** 实现以本文 + Sandbox 需求为准。栈以 §6 为准，编码从波次 1（§7.1）开始。
