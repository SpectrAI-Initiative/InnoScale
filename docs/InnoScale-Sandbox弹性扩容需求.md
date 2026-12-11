# InnoScale Sandbox / Agent in Sandbox 弹性扩容需求

> **地位**：需求稿（设计意图）。**现行运行拓扑与代码分层以 [架构.md](./架构.md) 为准**；出门条以 [Agent-in-Sandbox与OpenCode脱Next总验收.md](./Agent-in-Sandbox与OpenCode脱Next总验收.md) 为准。  
> **产品核心**：**Agent in Sandbox**——Agent 的执行生命在隔离沙箱里；沙箱可回收，但**上下文必须可离线持久化并可恢复**；稳定认知进入 **Agent Memory（可注入提示词的一等能力）**，而不是只靠 COS 对话 transcript，也不是现网几乎未闭环的 `notes`。  
> **相关现状（需求起草时）**：工具曾在应用容器 `execInWorkspace`；工作区在 `/research`；**对话**在 COS。现行执行面已是控制面 Broker + OpenCode 沙箱（见架构.md）。  

> **协作边界**：Billing 只输出余额/资格；本子系统属执行面 + Agent 上下文面，不得与 Billing 表/配置袋混用。  
> **与 K8s 无关**：不依赖自建 Kubernetes / `K8S_*`。  
> **选型结论（默认）**：腾讯云 **Agent 沙箱（AGS）** 优先；独享保障缺口时回退 **CVM**。详见 §4.2。  
> **限免期配额**：每用户同时最多 **2** 台通用沙箱，规格固定 **4C / 8GiB / 10GiB**；**本阶段只交付到限免期能力**（§6）。定制模板 / 更大规格 / 付费扩容另开。  
> **Runtime 引擎**：交互 Agent 执行引擎采用 OpenCode。源码留存、脱 Next、Gateway、官方 App 与删除 `plugins/` 见 [InnoScale-OpenCode-Runtime改造需求.md](./InnoScale-OpenCode-Runtime改造需求.md)。沙箱生命周期与配额仍以本文为准；与 OpenCode 文冲突时，会话执行引擎、流协议、源码寄存听 OpenCode 文。

---

## 1. 背景与问题

### 1.1 现状拓扑（问题侧）

```text
浏览器 ──► Nginx gateway ──► innoscale 应用容器（单 CVM）
                                 │
                                 ├─ LLM 编排 / 流式 SSE   ← 不读「真记忆」
                                 ├─ bash / 读写文件 / grep   ← 同盘易失
                                 ├─ 对话 transcript ──────────► COS（唯一真持久的 Agent 叙事）
                                 ├─ notes / MemoryPanel ──────► MySQL（写多读少，主循环不注入）
                                 └─ 运行时 cwd / venv / 进程态 ← 无离线权威
```

| 痛点 | 说明 |
|------|------|
| 执行面绑死应用机 | 并发 Agent 与编排争抢同一 CVM；隔离仅目录级 |
| **上下文分层残缺** | COS 只保存「说过什么」；不保存「沙箱里做到哪一步、环境长什么样」 |
| **假记忆** | 现网 `notes(type=memory)` / KAIROS UI **对 Agent 主路径基本无效**：无稳定注入、无 sandbox 绑定、产品壳不依赖 Notes；Sandbox 改造**不得**把 L3 建在其上 |
| 弹性差 | 无法按活跃 Agent 横向扩；回收实例等于丢掉未落盘的运行态 |
| 计费难对齐 | 无 per-sandbox 核时观测 |

### 1.2 目标一句话

**Agent 在 Sandbox 里工作；对话、运行时、记忆三层上下文可离线持久化；沙箱销毁后仍能恢复工作现场，并把稳定认知写入 Agent 记忆。**

### 1.3 现状能力盘点（验收必须对照）

| 层 | 现网权威存储 | 代码落点 | 沙箱化后缺口 |
|----|--------------|----------|--------------|
| **L1 对话 transcript** | COS `agent/{ownerUserId}/{workspaceId}/…` | `src/lib/storage/agent-history.ts` | 绑定 `sandboxId` / checkpoint 指针；继续 COS |
| **L2 运行时上下文** | **无** | `execInWorkspace`、workspace FS | **必须新建** checkpoint / restore |
| **L3 Agent Memory** | **无可用权威**（`notes` 写了也不进主循环） | `notes` / `MemoryPanel` / `kairos-memory`（遗留） | **必须新建**可注入的 Memory Store + 与 sandbox 生命周期联动；**禁止**以 `notes` 冒充 |
| **L0 工作区文件** | 宿主机用户目录 | ownership / filesystem | 挂载进 sandbox |

**结论**：只把 `bash` 挪到沙箱、或继续往 `notes` 里堆「记忆」，验收都不合格——前者是远程 exec，后者是死数据。

---

## 2. 目标与非目标

### 2.1 目标

1. **Agent in Sandbox**：每个活跃 Agent 会话（默认）绑定隔离沙箱；工具与工作目录在沙箱内执行。  
2. **三层上下文持久化**：L1 对话、L2 运行时、L3 记忆均有明确权威存储、写入时机、恢复语义（§5）。  
3. **离线可恢复**：沙箱 pause/销毁/崩溃后，再次打开同一 Agent 会话可恢复到「可继续干活」的状态（文件 + 运行时清单 + 对话 + 记忆注入）。  
4. **真记忆闭环**：L3 必须被 **每一轮 Agent system prompt 注入**；回收/压缩/显式更新可写入 L3；禁止只靠聊天记录，也禁止只写 `notes` 却不注入。  
5. **弹性扩容**：按活跃沙箱/队列扩缩；硬上限与熔断；优先 AGS 核时计量。  
6. **租户隔离**：跨用户零文件/零上下文串扰。  
7. **控制面稳定**：编排/鉴权/Billing/COS API 留在应用容器。  
8. **可验收**：§9.1 功能完整性 + §9.2 性能通过，并提交含典型 case 的 §9.3 验收报告后，才可 daily 切流。

### 2.2 非目标（本阶段不做）

| 不做 | 说明 |
|------|------|
| 把 LLM 推理搬进 sandbox | 模型调用仍在控制面；sandbox 是执行与文件世界 |
| 自建 Kubernetes | 不读 `K8S_*` / kubeconfig |
| 用 COS 对话 JSON 冒充运行时快照 | L1 ≠ L2 |
| **复活 / 依赖 MySQL `notes` 当 Agent Memory** | NotesPanel 未进主壳；现网 memory→notes **不注入**主循环；本需求另建 L3，遗留 notes 可继续给论文笔记等非 Agent 场景，但 **M1 验收不认 notes** |
| 自动把全部 shell 历史灌进 memory | 晋升有策略（§5.5），避免噪声 |
| 团队共享 sandbox / 共享记忆 ACL | 仍个人 ownership |
| 在线支付 / 按核时扣 credit 收银台 | M1 只记账事件 |
| Windows sandbox | Linux only |

---

## 3. 产品与运维模型

### 3.1 概念

| 术语 | 定义 |
|------|------|
| **控制面** | InnoScale 应用：OIDC、编排、Billing 门闩、COS 会话 API、记忆 API、Sandbox Broker |
| **Sandbox Runtime** | Agent 的执行世界（AGS 实例或 CVM） |
| **Agent 会话** | 用户可见的一次 Agent（rail 列表项）；消息在 COS |
| **运行时上下文（L2）** | 沙箱内为继续任务所需的环境：工作区视图、依赖清单、cwd、环境白名单、未完成任务摘要、可选 pause 快照 |
| **Agent Memory（L3）** | **可注入主循环**的稳定认知库（workspace 级为主）；权威在 COS Memory Store，不是 `notes` |
| **Memory 工作副本** | 沙箱 L0 内可选镜像文件（如 `.innoscale/MEMORY.md`），供工具读写；与 COS 权威同步 |
| **Checkpoint** | L2 落盘点；可附带触发 L3 晋升；关联 `sessionId` + `sandboxId` |
| **热池 / 冷扩 / 核时** | 同前版：就绪缓冲、创建新实例、`核数×时长` |

### 3.2 绑定粒度（决策）

**默认：一个 Agent 会话绑定一个活跃 sandbox（`per-agent-session`）。**  
**限免期硬顶：每用户同时最多 2 个活跃沙箱 = 最多 2 个 Agent session 同时跑**（`SANDBOX_MAX_PER_USER=2`）。第 3 个 ensure → **429**，提示释放或等待空闲回收；不得静默共用一台沙箱串会话。

| 方案 | 优点 | 缺点 | 结论 |
|------|------|------|------|
| per-user | 省钱 | 多 Agent 会话串环境、难做会话级恢复 | 不作默认 |
| **per-agent-session** | 对齐「Agent in Sandbox」与 L2 恢复键 | 实例更多 | **本阶段默认** |
| per-turn | 隔离极强 | 无法积累运行时，违背持久化目标 | 否决 |

同会话并发工具调用：在同一 sandbox 内**串行队列**。

### 3.3 生命周期（实例 × 上下文）

```text
Agent 会话需要执行
  → ensureSandbox(sessionId)
  → restore L2 checkpoint（若有）+ 挂载 L0 + 注入 L3 索引到控制面提示词
  → bound / busy
  → 定期或事件触发 checkpoint（L2）
  → 空闲 TTL / 用户离开
       → checkpoint(L2) → 可选 promote(L3) → pause 或 terminate
  → 用户再次打开同一会话
       → ensure + restore → 继续
```

| 事件 | 实例 | L1 对话 | L2 运行时 | L3 Agent Memory |
|------|------|---------|-----------|------------------|
| 每轮 Agent 请求 | 保持 | 读 COS | 已 restore 则保持 | **必注入** Memory Store 摘要进 system prompt |
| 工具显式更新记忆 | 保持 | — | 可写 L0 镜像 | 写 COS Memory Store（权威） |
| 窗口 compaction | 保持 | COS 换 summary | 不变 | 归档要点 **写入 Memory Store**（禁止只写 notes） |
| 空闲 TTL | pause/销毁 | 已在 COS | **强制 checkpoint** | 按 §5.5 晋升进 Memory Store |
| 崩溃 | failed | 已在 COS | 尽力 checkpoint | 不自动灌噪声 |
| 用户「记住」操作 | — | — | — | 写 Memory Store（新 UI/API，不走 NotesPanel） |

### 3.4 规格档位

| 档位 | vCPU | 内存 | 系统盘 | 限免期 |
|------|------|------|--------|--------|
| **`general`（通用沙箱）** | **4** | **8 GiB** | **10 GiB** | **唯一开放档** |
| 更大规格 / 定制模板 | TBD | TBD | TBD | **后续**（非本阶段） |

限免期不开放多档自选；产品只承诺上表 **通用沙箱**。

### 3.5 限免期配额（每用户）— 关键约束

> **限免期产品配额（控制面强制）：每用户可同时占用最多 2 台通用沙箱，规格固定 4C / 8GiB / 10GiB 系统盘。**  
> 即：**同时最多 2 个 Agent session 处于「已绑定可执行」状态。** 扩容与交付边界见 §6。

| 项 | 限免期约定 |
|----|------------|
| 规格 | 4 vCPU · 8 GiB 内存 · **10 GiB** 系统盘 |
| 并发 | **每 user ≤ 2** 活跃 sandbox（`SANDBOX_MAX_PER_USER=2`） |
| 模板 | **单一通用模板**（平台统一镜像）；用户不可自选任意 Custom 镜像商店 |
| 后续 | 定制模板、更大规格、更高并发、限免后付费套餐 → **另开需求**；本阶段不交付 |

#### 3.5.1 与腾讯云 AGS 规格对齐（已核对官网）

依据 [配额与使用限制](https://cloud.tencent.com/document/product/1814/123815) 与 Custom 说明：

| 需求 | AGS 公开能力 | 结论 |
|------|----------------|------|
| **4C / 8GiB** | Custom：CPU 含 `4`；内存比支持 **1:2** → 4C8G；预置 SWE-bench / OSWorld / All-In-One / Mobile 等亦为 4C/8GiB | **可直接配置** |
| **10 GiB 系统盘** | Custom 系统盘可选 **1 / 5 / 10 / 20 GiB** | **10Gi 在公开档位内，无需工单** |
| 平台账号总配额 | 单地域默认约 50 实例 / 50C / 100Gi（可提额，**非预留**） | 限免用户数 × 2 × 4C 需在运营侧算容量并视情况提额/分配额组 |

工作区正文仍优先挂 **COS/CFS（L0）**；**10Gi 系统盘**主要承载镜像、临时依赖与 ephemeral，大文件进持久卷，避免把用户仓库塞满系统盘。

#### 3.5.2 控制面行为

```text
ensureSandbox(userId, sessionId):
  active = list(creating|bound|busy sandboxes for userId)
  if active >= 2 and sessionId 尚未绑定其中之一:
      idle = active 中 status=bound 的（按 lastActiveAt LRU）
      if idle 足够让出名额:
          pause/release idle  // reason=quota_yield；busy/creating 永不抢占
      else:
          return 429  // 文案：最多同时有 2 个正在推理的 Agent
  规格写死 general = { cpu: 4, memoryGiB: 8, diskGiB: 10 }
```

- 同一 `sessionId` 已绑定：复用，不占第三个名额。  
- 仅打开过、当前不在推理的空闲沙箱（`bound`）可被新会话挤出；`busy` / `creating` 才硬挡第 3 台。  
- pause / terminated 不计入「活跃」。  
- Admin 运维强制回收可释放名额。  
- **禁止**限免期 UI 暴露「选规格 / 选模板 / 申请第 3 台」。

---

## 4. 架构设计

### 4.1 目标拓扑

```text
浏览器
  │
  ▼
控制面 innoscale
  ├─ Agent 编排 / SSE（LLM 在此）
  ├─ L1 Agent History API ──────────► COS（对话）
  ├─ L3 Agent Memory API ───────────► COS Memory Store
  ├─ L2 Checkpoint Store ───────────► COS（运行时清单/快照索引）
  └─ Sandbox Broker
        │ ensure / exec / checkpoint / restore
        ▼
     Sandbox Fleet（AGS 默认 / CVM 回退）
        │
        └─ L0 Workspace 挂载（COS/CFS）+ 可选 pause 态磁盘
```

**原则**：浏览器不直连 sandbox；LLM 不进 sandbox；**Agent 的「手和眼睛」在 sandbox，嘴和记忆索引在控制面。**

### 4.2 选型逻辑（AGS vs CVM）

#### 4.2.1 候选

| 候选 | 形态 |
|------|------|
| **A. AGS** | 托管容器沙箱；E2B 兼容；生命周期/暂停/COS·CFS 挂载；按**核时**计费 |
| **B. CVM 池** | 自管云主机 + Sandbox Agent；隔离强、运维重 |

#### 4.2.2 对比（含上下文能力）

| 维度 | AGS | CVM |
|------|-----|-----|
| Agent in Sandbox | 原生实例 + 命令/文件 API | 自研 Agent 守护进程 |
| L2 持久化 | 挂载 COS/CFS + **暂停恢复**；销毁前须导出 checkpoint | 云盘/CFS + 自研快照 |
| 核时 | `核×秒` 公开计费；配额≠预留 | 按机计费，易常驻浪费 |
| 独享保障 | 默认不保障供给 | 购机相对稳定；可谈预留 |
| 运维 | 低 | 高 |

刊例参考：[计费](https://cloud.tencent.com/document/product/1814/133249)（约 0.000081 元/核/秒 ≈ 0.2916 元/核·时）、[配额](https://cloud.tencent.com/document/product/1814/123815)。

#### 4.2.3 决策树

```text
要做 Agent in Sandbox + 可恢复上下文？
  ├─ 需要合同级独享 / AGS 能力缺口 / §9.2 性能连续不达标？
  │    └─ 是 → CVM 回退（同一 Broker 接口）
  └─ 否 → 默认 AGS
       └─ L2 必须：挂载持久卷 + TTL 前 checkpoint；优先用平台 pause 降费，超 TTL 销毁前仍要落盘 L2
```

| 对 | 错 |
|----|----|
| 默认 `SANDBOX_PROVIDER=ags` | 未评估 AGS 先自建 CVM 舰队 |
| L2 有独立权威，可离线恢复 | 以为 COS 对话 = 运行时已持久化 |
| 回收前强制 checkpoint + 条件晋升 L3 | 销毁实例后只靠用户翻聊天记录续聊 |

### 4.3 Provider 落地

| Provider | Broker 职责 |
|----------|-------------|
| AGS | 工具/实例 API、挂载、pause/kill、计量；控制面管 L1/L2/L3 语义 |
| CVM | 虚机生命周期 + 机上 Agent + 擦盘回池 |

`SANDBOX_PROVIDER=ags|cvm`；业务只打 §8 接口。

### 4.4 代码落点（建议）

| 区域 | 路径 | 职责 |
|------|------|------|
| Broker | `src/lib/sandbox/**` | ensure/exec/checkpoint/restore/release |
| Providers | `providers/ags.ts`, `cvm.ts` | 云适配 |
| L2 store | `src/lib/sandbox/runtime-context.ts` + COS | checkpoint 读写 |
| L3 Agent Memory | `src/lib/agent/memory-store.ts`（新建） | COS Memory Store CRUD、注入片段裁剪、与 L0 镜像同步 |
| L3 晋升 | `src/lib/sandbox/promote-memory.ts` | 回收/压缩 → Memory Store（**不写 notes**） |
| 提示词接线 | Agent 路由 / prompt 组装 | **每轮** `loadMemoryForPrompt(workspaceId)` |
| 工具 | `shell-tools` / `file-tools` + 可选 `updateAgentMemory` | 经 SandboxClient / Memory Store |
| 会话元数据 | agent-history 扩展 | `sessionId ↔ sandboxId ↔ checkpointId` |

### 4.5 工具与模型路由

| 能力 | 位置 |
|------|------|
| bash / grep / 文件工具 | Sandbox |
| LLM / SSE / compaction 编排 | 控制面 |
| L1 读写 | COS |
| L3 读写 | MySQL |
| L2 checkpoint | COS 对象或 DB + 可选对象快照 |

`SANDBOX_MODE=local_exec` 仅 local/daily 调试；**online 禁止**。

### 4.6 与 Billing

资格门闩在 ensure 之前；核时事件可记入 `sandbox_events`；**禁止** Billing 创建/销毁沙箱；**禁止**用有无沙箱冒充 credits。

---

## 5. Agent in Sandbox：三层上下文设计（核心）

### 5.1 分层定义（验收口径）

```text
┌─────────────────────────────────────────────────────────┐
│ L3 Agent Memory（跨会话、必须进主循环）                     │
│ 权威：COS Memory Store（同 owner 前缀）                    │
│ 注入：每一轮 Agent 请求的 system prompt                    │
│ 工作副本（可选）：L0 `.innoscale/MEMORY.md`                │
│ ❌ 不是 MySQL notes / MemoryPanel                        │
└─────────────────────────────────────────────────────────┘
            ▲ 晋升 / 显式更新 / compaction（§5.5）
┌─────────────────────────────────────────────────────────┐
│ L2 运行时上下文（会话级，「接着干」）                        │
│ 权威：checkpoint（COS）+ L0 持久卷                         │
│ 绑定：agent sessionId                                    │
└─────────────────────────────────────────────────────────┘
            ▲
┌─────────────────────────────────────────────────────────┐
│ L1 对话 transcript                                       │
│ 权威：COS agent history                                  │
└─────────────────────────────────────────────────────────┘
            ▲
┌─────────────────────────────────────────────────────────┐
│ L0 工作区文件                                            │
│ 权威：挂载卷 / 对象前缀                                   │
└─────────────────────────────────────────────────────────┘
```

| 层 | 持久化？ | 沙箱销毁后？ | 是否算 Agent Memory |
|----|----------|--------------|---------------------|
| L0 | 是 | 仍在 | 否（可含 MEMORY 镜像文件，权威仍在 L3） |
| L1 | 是 | 仍在 COS | **否**（对话 ≠ 记忆） |
| L2 | **必须** | checkpoint 恢复 | **否**（可晋升） |
| L3 | **必须且可注入** | 仍在 COS | **是** |

### 5.2 L1 对话（保持并增强）

- 继续 COS；API 形状兼容。  
- 会话元数据增加：`activeSandboxId`、`lastCheckpointId`、`runtimeStatus`。  
- compaction：压缩结果写入 L1；**同时**把应保留的稳定要点写入 **L3 Memory Store**（见 §5.4），**不要**再以「保存到 notes」作为 Agent 记忆完成条件。

### 5.3 L2 运行时上下文（新建）

#### 5.3.1 checkpoint payload（必选字段）

| 字段 | 说明 |
|------|------|
| `sessionId` / `userId` / `workspaceId` | 归属 |
| `sandboxId` / `provider` | 来源实例 |
| `cwd` | 相对 workspace |
| `envAllowlist` | 显式 env（无平台密钥） |
| `artifactManifest` | 关键路径 + 哈希/mtime |
| `dependencyManifest` | 依赖锁/已装包摘要 |
| `openTasks` | 未完成任务短摘要 |
| `memoryStoreEtag` | 当时 L3 版本，便于恢复后一致性检查 |
| `createdAt` / `reason` | `periodic` \| `pre_reclaim` \| `user` \| `crash_best_effort` |

**默认不进 L2**：全量 stdout、平台密钥、他户数据。

#### 5.3.2 存储

- Checkpoint JSON：COS `agent/{owner}/{workspaceId}/runtime/{sessionId}/checkpoints/…`  
- 大文件靠 L0；AGS pause 只作加速，**不能**替代控制面 checkpoint 索引。

#### 5.3.3 恢复（ensure）

1. 读最新 checkpoint → 建沙箱 → 挂 L0 → 应用 cwd/依赖策略。  
2. 控制面加载 **L3 Memory Store → 注入提示词** + L1 消息。  
3. 可选：把 L3 渲染为 L0 `.innoscale/MEMORY.md` 供工具阅读。  
4. checkpoint 失败 → `degraded`，仍注入 L3（若有）。

### 5.4 L3 Agent Memory（新建真记忆，不用 notes）

#### 5.4.1 为什么弃用 notes 作为 Agent Memory

| 事实 | 含义 |
|------|------|
| `NotesPanel` 未挂主壳 | 用户主路径不靠 notes |
| `buildMemorySystemSection` **未接入** Agent 请求组装 | 写入 notes 的内容**下一轮 Agent 看不见** |
| `/api/agent/memory`、compaction→`notes` | 形成「假闭环」：像有记忆，实为旁路存储 |
| 论文/其它笔记仍可能用 `notes` | **保留表给非 Agent 场景**；与 Agent Memory **分家** |

#### 5.4.2 权威模型（Memory Store）

- **范围**：默认 **workspace 级**（跨该工作区多个 Agent 会话共享稳定认知）；会话级 delta 可选，合并进 workspace store。  
- **存储**：COS（与 L1 同 CAM/桶策略，不同 key）  
  - `agent/{ownerUserId}/{workspaceId}/memory/store.json`  
- **Schema（示意）**：

```json
{
  "version": 1,
  "updatedAt": "ISO-8601",
  "entries": [
    {
      "id": "m_xxx",
      "kind": "user|feedback|project|reference",
      "text": "……",
      "source": "tool|compaction|reclaim_promote|user",
      "sessionId": "optional",
      "createdAt": "ISO-8601"
    }
  ]
}
```

- **注入预算**：控制面按 token/字符上限裁剪（新条目优先或按 kind 权重）；超限丢弃低优先级，**不得**静默不注入整库。  
- **并发**：COS 条件写 / etag；与现网 agent-history 乐观策略同类。

#### 5.4.3 工作副本（L0）

- 路径建议：`{workspace}/.innoscale/MEMORY.md`（或 `memory/entries.json`）。  
- 用途：Agent 用 `readFile`/`writeFile` 自助维护；**checkpoint / 回合结束**时 sync 到 COS 权威（冲突以 COS 合并策略为准，M1 可「权威覆盖镜像」或「镜像提交为 patch」二选一，须在实现说明写死）。  
- 沙箱销毁不丢记忆：因权威在 COS，不依赖活实例。

#### 5.4.4 写入触发

| 触发 | 行为 |
|------|------|
| 每轮请求 | **只读注入**；不因旁路失败而跳过 Agent |
| 专用工具或结构化协议 | `updateAgentMemory` / 约定 front-matter；写 COS |
| compaction | 稳定要点 → Memory Store（**禁止**再把「已写入 notes」当完成） |
| reclaim / TTL | §5.5 晋升 → Memory Store |
| 用户「记住」 | 新 API `POST .../agent-memory`；**不**调用以 notes 为后端的旧 `/api/agent/memory` 作为权威 |

#### 5.4.5 与遗留代码关系

- M1：**新路径不读不写** `notes` 作为 Agent Memory。  
- 旧 MemoryPanel / `/api/agent/memory` / dream：标为 legacy；可后续删或改造成 Memory Store 的薄 UI，**不阻塞**本需求。  
- 单测：断言 prompt 组装调用 `loadMemoryForPrompt`；断言 promote/compaction **目标为 Memory Store**。

**验收定义**：清掉沙箱与 L2 后，新实例上 Agent **无需翻完整聊天记录** 也能在提示词约束下复述 Memory Store 中的偏好/决策（见 §9.1 F7、§9.3 Case C3）。

### 5.5 晋升策略（L2/L1 增量 → L3 Memory Store）

```text
候选（openTasks、用户明确偏好、compaction 要点）
  → kind：user | feedback | project | reference
  → 过滤：可从代码/git 直接推导的不写；整段 shell 日志不写
  → 去重：与现有 entries 文本相似则合并/跳过
  → append/upsert → COS store.json
  → 可选刷新 L0 MEMORY.md 镜像
  → 下一轮请求自动注入
```

晋升失败：**不得**丢掉 L2 checkpoint；告警可重试。

### 5.6 工作区 L0

AGS COS/CFS 按用户或 workspace 隔离；回收零残留；对话/Memory/checkpoint key 分前缀。

### 5.7 密钥

平台密钥不进 sandbox / L2 / L3。AGS Key 仅控制面 SSM。

---

## 6. 弹性扩容与限免期策略

> **本阶段交付边界**：只做到 **限免期（限时免费窗口）** 所需的 Sandbox / Agent in Sandbox 能力即可。  
> 限免结束后的付费扩容包、自选规格、定制模板、更高并发、按核时扣 credit 等 **不在本阶段范围**，另开需求。  
> 限免与 Billing 账期赠送的关系见 [计费与Daily总验收.md](./计费与Daily总验收.md)；Sandbox **只消费**「是否仍在限免/是否有调用资格」，不实现赠送账本。

### 6.1 限免期产品策略

限免期内，符合资格的用户按 **固定通用沙箱** 使用（与 §3.5 一致）：

| 项 | 限免期约定 |
|----|------------|
| 资格 | 处于 Billing **限时免费窗口**内，且调用资格通过（有 credits / 未硬拦） |
| 规格 | **仅** `general`：**4C / 8GiB / 10GiB** |
| 并发 | **每用户同时最多 2** 个活跃 Agent session（2 台沙箱） |
| 模板 | 平台统一通用模板；不开放定制镜像商店 |
| 扩容含义 | 平台侧按活跃用户弹性创建/回收 AGS 实例；**不是**用户自助加买算力 |
| 超限 | 第 3 台 → **429**；无资格 / 窗口外 → 与 Billing 门闩一致拒绝 ensure |
| 回收 | 空闲 TTL → checkpoint（+ 可选 Memory 晋升）→ pause/销毁，释放名额与费用 |

限免窗口关闭后（本阶段行为）：

- **默认**：新 ensure **拒绝**（或仅保留只读对话），直到后续「付费/加购沙箱」需求上线。  
- **不做**：自动升规格、自动提并发、按核时从 credit 扣沙箱费（记账事件可留，扣费另案）。

### 6.2 本阶段交付范围（到限免期为止）

| 交付 | 说明 |
|------|------|
| 要做 | AGS 通用沙箱；每用户 2×4C8G10Gi；L0–L3；ensure/回收/熔断；限免资格门闩；§9 验收 |
| 不做 | 定制模板、更大规格、并发 &gt;2、CVM 舰队（除非 §4.2.3 被迫回退）、核时扣 credit、限免后的商业套餐 |

### 6.3 水位与扩缩（限免期运营）

水位：`warm_ready`、`bound_*`、`pending_creates`、`queue_depth`、`cpu_core_hours`、`create_fail_rate`、`checkpoint_fail_rate`。

扩缩要点：

- 平台硬顶 `SANDBOX_MAX_INSTANCES`：按 **预计限免用户数 × 2** 估算，并预留余量；不足则提 AGS 配额/告警，而不是放开每用户第 3 台。  
- 每用户硬顶 **`SANDBOX_MAX_PER_USER=2`**（限免写死）。  
- AGS：按需创建 + TTL/pause/销毁；销毁前 **checkpoint 门闩**。  
- 创建失败 → 503/429；滚动失败率 &gt; 5% → 熔断冷扩并告警。  
- daily / prod（或限免流量所在环境）分池，避免互抢。

容量粗算（运营用）：活跃限免用户 \(N\) 峰值同时满开时约需 \(2N\) 实例、\(8N\) 核、\(16N\) GiB 内存；对照 AGS 账号配额提前提额。

### 6.4 时延

见 §9.2（P1–P5）；本阶段按限免规格 `general` 验收即可。

---

## 7. 安全与多租户

1. 网络最小权限；禁元数据与管理网。  
2. 短时执行票据绑定 `sandboxId+sessionId+userId+exp`。  
3. L1/L2/L3 读取均走 ownership。  
4. 跨用户零串扰（文件、checkpoint、memory）。  
5. sandbox 不可信；控制面校验保留。

---

## 8. API / 契约

### 8.1 Broker

```text
ensureSandbox({ userId, workspaceId, sessionId, tier? })
  → { sandboxId, status, runtimeStatus, checkpointId? }

exec / readFile / writeFile / listDirectory / grep
  → 现网工具结果形状

checkpoint({ sessionId, reason }) → { checkpointId }
restore({ sessionId, checkpointId? }) → { ok, runtimeStatus }

releaseSandbox({ sessionId|sandboxId, reason, promoteMemory?: boolean })

getMetering(...)
promoteMemory({ sessionId, workspaceId, trigger }) → { memoryStoreEtag }  // → COS Memory Store
```

### 8.2 运维 / 用户 / Memory API（建议）

| 方法 | 路径 | 权限 | 作用 |
|------|------|------|------|
| GET | `/api/sandbox/instances` | Admin | 实例水位 |
| POST | `/api/sandbox/instances/:id/reclaim` | Admin | 强制回收（须 checkpoint） |
| GET | `/api/sandbox/me` | 用户 | 本人实例 |
| GET | `/api/workspaces/:id/agent-sessions/:sid/runtime` | 用户 | L2 状态 |
| POST | `/api/workspaces/:id/agent-sessions/:sid/checkpoint` | 用户 | 手动 checkpoint |
| GET | `/api/workspaces/:id/agent-memory` | 用户 | 读 Memory Store |
| PUT/PATCH | `/api/workspaces/:id/agent-memory` | 用户 | 增删改条目（etag） |
| GET | `/api/sandbox/metering` | Admin | 核时 |

**禁止**：M1 将上述 Memory API 实现为对 `notes` 表的代理。

### 8.3 数据模型

| 表/对象 | 用途 |
|---------|------|
| `sandbox_instances` | 实例；含 `session_id`、`user_id`、`provider_ref`、规格 |
| `sandbox_events` | 审计与核时 |
| COS `…/runtime/…/checkpoints/` | L2 |
| COS agent history | L1 |
| COS `…/memory/store.json` | **L3 权威** |
| L0 `.innoscale/MEMORY.md` | L3 工作副本（非权威） |
| `notes` | **非本需求 L3**；遗留/其它功能自便 |

### 8.4 环境变量

| 变量 | 含义 |
|------|------|
| `SANDBOX_MODE` | `off` \| `local_exec` \| `remote` |
| `SANDBOX_PROVIDER` | `ags` \| `cvm` |
| `SANDBOX_IDLE_TTL_SEC` | 空闲回收；到期前强制 checkpoint |
| `SANDBOX_CHECKPOINT_INTERVAL_SEC` | 周期 checkpoint（0=关闭，仅事件触发） |
| `SANDBOX_PROMOTE_ON_RECLAIM` | `true`：回收时晋升到 **Memory Store** |
| `AGENT_MEMORY_PROMPT_MAX_CHARS` | 注入 system prompt 的上限 |
| `SANDBOX_MAX_INSTANCES` | 平台级实例硬顶 |
| `SANDBOX_MAX_PER_USER` | 限免期 **`2`** |
| `SANDBOX_DEFAULT_TIER` | 限免期 **`general`**（4C/8Gi/10Gi，写死映射） |
| `SANDBOX_AGS_*` / `SANDBOX_CVM_*` | Provider 配置（SSM）；含通用模板 tool 名与 4C8G10Gi 资源声明 |

---

## 9. 验收

验收只分两块：**功能完整性**、**性能**。通过后须提交 **§9.3 验收报告**（含典型 case），方可申请 daily 切流。

环境约定：daily；规格 **`general`（4C / 8GiB / 10GiB）**；Provider 默认 AGS。

### 9.1 功能完整性验收

须同时覆盖：执行面、限免期配额、Agent in Sandbox 上下文（L0–L3）。缺任一则不算通过。

| # | 验收点 | 通过标准 |
|---|--------|----------|
| F1 | 工具在 sandbox | `bash`/文件工具跑在沙箱内，不在应用容器；规格为 4C8G10Gi |
| F2 | 多租户隔离 | 两用户同时跑；互不可见对方文件 / Memory / checkpoint |
| F3 | 会话复用 | 同 Agent session 多轮复用同一 sandbox |
| F4 | 限免并发顶 | 同用户第 3 个 session ensure → **429**；已有 2 台可续 |
| F5 | 回收与 checkpoint | TTL/手动 reclaim 前 L2 checkpoint 成功；实例 pause 或销毁 |
| F6 | 冷恢复 | 销毁后重开**同一** session：能继续任务（文件可达 + 任务目标可接上）；失败须明确 `degraded`，不 500 |
| F7 | Agent Memory | 稳定偏好经晋升或显式写入 **COS Memory Store**；下一轮 **prompt 注入**可见；**不以 notes 为权威** |
| F8 | 对话仍在 COS | L1 transcript 跨浏览器可回显 |
| F9 | 门闩与故障 | Billing 余额 0 不建沙箱；云 API 故障有明确错误、不串数据 |
| F10 | 构建 | `npm run lint` / `npm test` / `npx tsc --noEmit`；`verify:standalone` |

本阶段 / 限免期不做：自选规格/定制模板/第 3+ 并发、按核时扣 credit、限免后付费套餐、未验收就 prod 切流。

### 9.2 性能验收

延迟类取 **P95**（附记 P50/P99）。

| ID | 指标 | 门禁 |
|----|------|------|
| P1 | 热绑定 → 首条轻量命令 | ≤ **2s** |
| P2 | 冷启动可 exec（AGS） | ≤ **15s** |
| P3 | 已绑定轻量 exec 往返 | ≤ **500ms** |
| P4 | 回收完成并可再 ensure | ≤ **30s** |
| P5 | 含 restore 的冷 ensure（同 session） | ≤ **20s** |
| P6 | 超时 / 满载拒绝 | 有明确错误，**禁止** SSE 挂死；第 3 会话 429 快速返回 |
| P7 | 应用机保护 | 用户 bash 重负载时，应用容器 CPU **不**随其近似线性上涨 |
| P8 | 回收后无租约泄漏 | 测试账号活跃实例在回收窗口后归零（或仅配置内缓冲） |

### 9.3 验收报告（必交）

切流 / 宣布 M1 完成前，须提交一份 **《Sandbox / Agent in Sandbox 验收报告》**（可放 `docs/` 或评审附件），至少包括：

1. **环境**：日期、地域、Provider、镜像/模板、`general` 规格确认  
2. **功能完整性**：§9.1 逐条 ☐/结论与证据（日志、截图或录屏链接）  
3. **性能**：§9.2 实测表（P50/P95/P99 或说明样本不足原因）  
4. **典型 case**（下面清单须全部跑完并写结果；可附步骤摘要）  
5. **遗留问题与是否批准切流**签字  

#### 典型 case（报告必含）

| Case | 场景 | 要证明什么 |
|------|------|------------|
| **C1 双会话干活** | 用户 A 同时开 2 个 Agent，各写不同文件、跑命令 | 两台 4C8G10Gi；互不串盘；第 3 个限免顶被 429 |
| **C2 回收再续聊** | 会话内改文件 → reclaim → 同 session 再说「继续」 | L2 恢复或显式 degraded；能找到先前文件/目标 |
| **C3 记忆真注入** | 会话中明确偏好 → 回收晋升 → 新沙箱问偏好 | 答对；证据显示来自 Memory Store 注入，而非 notes |
| **C4 两用户隔离** | U1/U2 并行 C2 类操作 | 零交叉读写 |
| **C5 应用机不扛活** | 沙箱内打满 CPU 一段时间 | 监控对比：负载在沙箱侧，应用机无明显跟涨 |
| **C6 对话回显** | 换浏览器打开同一 Agent | COS L1 消息仍在 |

报告模板可极简，但 **C1–C6 缺一不可**。

---

## 10. 风险与禁止事项

1. **禁止**把「已上 COS 的对话」宣传成运行时已持久化或已有 Agent Memory。  
2. **禁止**用 MySQL `notes` / 旧 MemoryPanel 冒充 L3 验收通过。  
3. **禁止**回收沙箱而不 checkpoint（除非声明无运行时）。  
4. **禁止**自动晋升把全量日志写入 Memory Store。  
5. **禁止**存在「写入记忆但不注入 prompt」的主路径。  
6. **禁止** online `local_exec`；禁止浏览器直连 sandbox。  
7. **禁止** Billing 与 Sandbox/Memory 配置袋混用；禁止自建 K8s；未过 §9 验收并提交报告就改 prod。  
8. **禁止**把 AGS 配额当独享预留对外承诺。  
9. checkpoint / Memory Store / 挂载失败可观测，避免静默 degraded。  
10. **本阶段只交付限免期能力**（§6）；禁止把「付费扩容 / 定制规格」塞进本需求验收。  
