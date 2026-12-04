# OpenCode 协议清单：v2.4.3

> 由 `node resource/opencode/tools/pin.mjs protocol` 生成，请勿手改。
> 声明部分来自该 pin 自带的 `packages/protocol/openapi.json`，实测部分来自 `smoke` 命令的报告。

| 项 | 值 |
|---|---|
| pin | v2.4.3 |
| 上游 | v2.4.3 @ 4e517ca4987f |
| OpenCode 版本 | 2.4.3（runtime 的 `/api/info` 与 App 构建物都报告这个值） |
| 补丁系列 | 2ebb9f6498f7 |
| 实测 | 46 / 100 种事件被触发，共 461 条；90/90 项检查通过 |
| 生成时间 | 2026-12-04T09:37:31.229Z |

## 1. 基本约定

- **前缀**：所有 HTTP 接口都在 `/api/*` 下；静态 App 在 `/`。
- **鉴权**：两种凭证。上游的是 `Authorization: Basic base64(opencode:<服务密码>)`；这个 pin 另加 `Authorization: Bearer <Runtime Ticket>`（需求 §6.4 第 2 条，Ed25519 签名的 JWT，声明 `sandboxId`、`opencodeSessionId`、`userId`、`exp`）。两种都不带或带错一律 `401`，响应体 `{"_tag":"UnauthorizedError","message":"Authentication required"}`。镜像建议 Broker 不传服务密码：上游在没有密码时自己随机生成一个，只留在服务进程的内存里（pin 的补丁让它不进日志），Gateway 的 Ticket 就是唯一的入口（见 §6）。
- **Ticket 的有效期**：运行时对 `exp` 留 5 秒时钟偏差，并且**拒收 `exp` 在一小时之后的票**，和拒收过期的票一样答 `401`（pin 的补丁）：票是发给携带它的那一个请求的，在 Gateway 与沙箱之间它就是一份在外的凭证，控制面签票时 TTL 写错了也不能变成一张长期的票。控制面签票的 TTL 应当是秒级（本仓库的参考实现默认 30 秒，见 `tools/lib/ticket.mjs`）。
- **错误体**：统一形如 `{"_tag":"<错误名>","message":"…"}`。
- **SSE**：`GET /api/event`，可选 `?types=a,b` 过滤类型。每一帧只有一行 `data:`，内容是一个 JSON 信封，**没有 `event:` 行**，类型在信封的 `type` 字段：

```json
{
  "id": "evt_24066a241001WmkKoGHHwAQaFJ",
  "created": 1796376797761,
  "type": "session.text.delta",
  "location": {
    "directory": "/workspace"
  },
  "data": {
    "sessionID": "ses_dbf9965aeffeBu0avTdQy0p7w5",
    "assistantMessageID": "msg_240669f3d001HNd7IfrpEmIN4K",
    "ordinal": 0,
    "delta": "Hello from the InnoScale mock relay."
  }
}
```

  `data` 是事件自己的字段，几乎所有会话事件都带 `sessionID`。带 `durable` 的事件有单调递增的 `seq`。
- **流是易失的，也没有游标**：`GET /api/event` 只有 `types` 一个参数，没有 `after`、`cursor`，事件信封里也没有可以让客户端带回来的事件 ID；慢消费者会溢出，断开期间的事件不会补发。重新订阅就是一个新的订阅，从那一刻起的事件才会到达。一条连接收到的是运行时的**全部**事件：`types` 只按类型过滤，没有按会话或目录过滤的参数。Gateway 按浏览器的连接一一透传即可，不必为每个会话各开一条上游连接；一个浏览器连接对应一条上游连接，连接数随标签页数走，这是验收表里「单会话事件不得拖死控制面」在这条运行时上的事实依据。
- **断线之后怎么补**：靠各资源自己的接口，它们才带游标。会话的消息用 `GET /api/session/{id}/message`（`cursor` 翻页，`order=asc` 从头拉）读全量，这是补齐一页界面的正路；会话日志用 `GET /api/experimental/session/{id}/log?after=`；后台 shell 的输出用 `GET /api/shell/{id}/output?cursor=`；仍在等待的审批用 `GET /api/session/{id}/permission` 列出。官方 App 自己就是这样恢复的（`e2e` 里的刷新与断线重连）。
- **会话 ID** 形如 `ses_…`，消息 `msg_…`，权限请求 `per_…`，工具调用由模型给出（如 `call_…`）。

模型调用失败时，运行时把 Relay 的答复告诉客户端，但不带它自己出示的凭证（`smoke` 每次复核：失败回合的事件、消息、导出、会话信息里都没有 Relay 凭证）：

- Relay 答鉴权错误（实测 `401`）：回合立刻以 `session.execution.failed` 结束，先有 `session.step.failed`。错误对象是 `{"type":"provider.auth","message":…,"status":401,"response":{"body":…}}`，进事件、也进会话消息（那条消息 `outcome` 为 `failed`），浏览器看得到。**所以 Relay 的错误正文里不能带凭证**：它原样到达浏览器。
- Relay 答 `5xx`、断开连接，或声明是事件流却发了别的内容：运行时当作一时的故障，自动重试 10 次（实测三种情况都是约 85–90 秒，间隔从 2 秒逐次加长到 12 秒），每次重试发一条 `session.retry.scheduled`（带第几次尝试），其间会话保持忙碌；10 次都失败后回合以 `session.execution.failed` 结束，错误类型依次是 `provider.internal`、`provider.transport`、`provider.invalid-output`。控制面的 Relay 应当只对真正一时的故障答 `5xx`，其余答明确的 `4xx`，用户才不必等上这一分半钟。

## 2. 经 Gateway 的路径映射

官方 App 构建物的服务地址是同源 `/api/opencode`，SDK 在其后拼接 `api/<路由>`，所以浏览器实际发出的是：

```text
浏览器  GET /api/opencode/api/event
Gateway 剥掉 /api/opencode  →  沙箱 GET /api/event
```

即 **原样保留 `/api/…`，只去掉 `/api/opencode` 前缀**。SSE 需要流式透传；§5 的路由需要 WebSocket 升级；§6 的路由不应转发。

运行时读路径比看上去宽松，Gateway 匹配时必须至少和它一样宽，否则拦不住：

- 以字面的 `/api/` 开头才算接口（这一段原样比较），其余路径都不是接口（`GET` 得到的是 App 的页面）；
- `/api/` 之后每段百分号解码一次，连续的和末尾的 `/` 不计，**不分大小写**；`.` 和 `..` 段不解析（答 `404`），解码出来的 `/` 也只是一段里的一个字符。

所以 `/api/%63redential`、`/api//credential`、`/api/CREDENTIAL` 到了运行时都是 `/api/credential`，`POST /api/PAIR` 就是配对。拿原样去匹配、只按拒绝名单拦的 Gateway，会被换个写法绕过。

因此 Gateway 剥掉前缀后这样匹配：以 `/` 分段，每段解码一次，空段去掉，`{param}` 是一段、`*` 是余下的路径，然后**按原样、区分大小写**地与本 pin 声明的接口逐字比对。只有规范化之后恰好是声明过的某个接口（§4 与 §6 的四张表，附录列全）才转发，并且转发规范化后的那个路径，运行时读到的才是 Gateway 匹配过的；其余路径一律不转发。声明的接口没有两个只差大小写，所以逐字比对放行的那一个，就是运行时执行的这一个。

本仓库的模拟 Gateway（`tools/lib/gateway.mjs`）就是这么做的：`e2e` 命令据此证明官方 App 不需要声明之外的任何路径，`smoke` 每次用上面几种写法复核它。

请求里的 `location[directory]` 查询参数（或 `x-opencode-directory` 头）指定工作目录。Gateway 原样转发即可：镜像里它只能是沙箱的工作区、App 在数据目录里建的 worktree，或二者之下的目录，别的目录与不存在的目录一样得到 `404 LocationNotFoundError`（pin 补丁，见 §6）。请求里以路径指到文件的参数（`fs/list`、`fs/write` 的 `path`）和提示词附带的文件（`files[].uri`）同理。

`GET /api/info` 只返回版本、pid、临时目录和能力，不带运行时自己的主机名和监听地址（pin 补丁，见 §6）。

## 3. 事件类型（声明 100 种，实测 46 种）

| 事件 | 实测到的 `data` 字段 | 冒烟中出现 |
|---|---|---|
| `location.shutdown` |  |  |
| `models-dev.refreshed` |  |  |
| `credential.updated` |  |  |
| `credential.switched` |  |  |
| `integration.updated` |  | 是 |
| `provider.updated` |  | 是 |
| `model.updated` |  | 是 |
| `agent.updated` |  | 是 |
| `session.created` | sessionID, slug, version, projectID, location, subpath, model | 是 |
| `session.agent.selected` |  |  |
| `session.model.selected` |  |  |
| `session.moved` |  |  |
| `session.renamed` | sessionID, title | 是 |
| `session.metadata.updated` |  |  |
| `session.permissions` |  |  |
| `session.viewed` |  |  |
| `session.archived` |  |  |
| `session.unarchived` |  |  |
| `session.usage.updated` | sessionID, cost, tokens | 是 |
| `session.deleted` |  |  |
| `session.forked` |  |  |
| `session.inbox.delivered` | sessionID, inboxID | 是 |
| `session.inbox.enqueued` | inboxID, sessionID, item | 是 |
| `session.inbox.cancelled` |  |  |
| `session.inbox.delivery.changed` |  |  |
| `session.execution.started` | sessionID | 是 |
| `session.execution.succeeded` | sessionID | 是 |
| `session.execution.failed` | sessionID, error | 是 |
| `session.execution.interrupted` | sessionID, reason | 是 |
| `session.instructions.updated` | sessionID, delta | 是 |
| `session.synthetic` |  |  |
| `session.skill.activated` |  |  |
| `session.shell.started` |  |  |
| `session.shell.ended` |  |  |
| `session.step.started` | sessionID, agent, model, assistantMessageID, snapshot, started | 是 |
| `session.step.first-token` | sessionID, assistantMessageID | 是 |
| `session.step.streamed` | sessionID, assistantMessageID | 是 |
| `session.step.ended` | sessionID, assistantMessageID, finish, rawFinish, tokens, cost, snapshot, files | 是 |
| `session.step.failed` | sessionID, assistantMessageID, error, rawFinish, tokens, cost, snapshot, files | 是 |
| `session.text.started` | sessionID, assistantMessageID, ordinal | 是 |
| `session.text.delta` | sessionID, assistantMessageID, ordinal, delta | 是 |
| `session.text.ended` | sessionID, assistantMessageID, ordinal, text | 是 |
| `session.reasoning.started` |  |  |
| `session.reasoning.delta` |  |  |
| `session.reasoning.ended` |  |  |
| `session.tool.input.started` | sessionID, assistantMessageID, id, name | 是 |
| `session.tool.input.delta` |  |  |
| `session.tool.input.ended` | sessionID, assistantMessageID, id, text | 是 |
| `session.tool.called` | sessionID, assistantMessageID, id, input, executed | 是 |
| `session.tool.progress` | sessionID, assistantMessageID, id, metadata | 是 |
| `session.tool.success` | sessionID, assistantMessageID, id, content, metadata, executed | 是 |
| `session.tool.failed` | sessionID, assistantMessageID, id, error, executed | 是 |
| `session.retry.scheduled` |  |  |
| `session.compaction.started` |  |  |
| `session.compaction.delta` |  |  |
| `session.compaction.ended` |  |  |
| `session.compaction.failed` |  |  |
| `session.revert.staged` |  |  |
| `session.revert.cleared` |  |  |
| `session.revert.committed` |  |  |
| `filesystem.changed` |  |  |
| `reference.updated` |  | 是 |
| `permission.asked` | id, sessionID, action, resources, save, source | 是 |
| `permission.replied` | sessionID, requestID, reply | 是 |
| `plugin.updated` |  | 是 |
| `project.updated` | id, canonical, vcs, time, sandboxes | 是 |
| `worktree.updated` | projectID | 是 |
| `worktree.resolved` | projectID, directory, previous | 是 |
| `command.updated` |  | 是 |
| `config.updated` |  |  |
| `skill.updated` |  | 是 |
| `pty.created` |  |  |
| `pty.updated` |  |  |
| `pty.exited` |  |  |
| `pty.deleted` |  |  |
| `persistent-pty.added` |  |  |
| `persistent-pty.removed` |  |  |
| `persistent-pty.updated` |  |  |
| `shell.created` | info | 是 |
| `shell.exited` | id, exit, status | 是 |
| `shell.deleted` |  |  |
| `experimental.job.updated` | info | 是 |
| `form.created` | form | 是 |
| `form.replied` | id, sessionID, answer | 是 |
| `form.cancelled` |  |  |
| `websearch.updated` |  | 是 |
| `experimental.push.updated` |  |  |
| `artifact.updated` |  | 是 |
| `session.status` |  |  |
| `session.idle` |  |  |
| `tui.prompt.append` |  |  |
| `tui.command.execute` |  |  |
| `tui.toast.show` |  |  |
| `tui.session.select` |  |  |
| `installation.updated` |  |  |
| `installation.update-available` |  |  |
| `vcs.branch.updated` | branch | 是 |
| `mcp.status.changed` |  |  |
| `mcp.resources.changed` |  |  |
| `experimental.mcp.event` |  |  |

一轮普通回复依次出现：`session.inbox.enqueued` → `session.execution.started` → `session.inbox.delivered` → `session.step.started` → `session.step.first-token` → `session.text.started` → `session.text.delta`×N → `session.text.ended` → `session.step.ended` → `session.usage.updated` → `session.execution.succeeded`。
需要审批的工具在 `session.tool.called` 之后发出 `permission.asked`，回复后是 `permission.replied`。拒绝一次审批的回合以 `session.execution.interrupted` 收尾。

`question` 工具向用户提问时不发 `permission.asked`，而是发 `form.created`：表单列在 `GET /api/session/{id}/form`（`metadata.kind` 为 `question`，字段的键是 `q0`、`q1`…），客户端用 `POST /api/session/{id}/form/{formID}/reply` 回答，请求体 `{"answer":{"q0":"<选项>"}}`，答 `204`，随后是 `form.replied`，答案回到模型。`websearch` 第一次用时也以一个表单问用户是否允许网页搜索（`metadata.kind` 为 `websearch.provider`）。这几条表单路由是 App 的普通路由，Gateway 照常转发。

## 4. 关键路由

请求体字段加粗的为必填。

| 方法 | 路径 | operationId | 请求体 | 200 响应 |
|---|---|---|---|---|
| GET | `/api/info` | server.info |  | ServerInfo |
| GET | `/api/event` | event.subscribe |  | SSE |
| POST | `/api/session` | session.create | id, parentID, title, agent, model, location, metadata, permissions | Session.Info |
| GET | `/api/session/{sessionID}` | session.get |  | Session.Info |
| PATCH | `/api/session/{sessionID}` | session.update | title, metadata, permissions, archived | — |
| DELETE | `/api/session/{sessionID}` | session.remove |  | — |
| POST | `/api/session/{sessionID}/prompt` | session.prompt | id, **text**, files, agents, skills, metadata, delivery, resume | Session.Inbox.User |
| POST | `/api/session/{sessionID}/interrupt` | session.interrupt |  | SessionInterruptResponse |
| GET | `/api/session/{sessionID}/permission` | session.permission.list |  | [Permission.Request] |
| POST | `/api/session/{sessionID}/permission/{requestID}/reply` | session.permission.reply | **decision**, message | — |
| GET | `/api/session/{sessionID}/message` | session.message.list |  | SessionMessagesResponse |
| GET | `/api/provider` | provider.list |  | [Provider.Info] |
| GET | `/api/model` | model.list |  | [Model.Info] |
| GET | `/api/config` | config.get |  | application/json |
| GET | `/api/agent` | agent.list |  | [Agent.Info] |
| GET | `/api/project` | project.list |  | application/json |
| GET | `/api/location` | location.get |  | Location.PublicInfo |
| POST | `/api/worktree` | worktree.create | **projectID**, from, branch, directory, name | Worktree.Info |
| GET | `/api/fs/list` | fs.list |  | [FileSystem.Entry] |
| GET | `/api/fs/read/*` | fs.read |  | application/octet-stream |
| GET | `/api/experimental/session/{sessionID}/export` | experimental.session.export |  | SessionTransfer.Data |

建立会话时就可以带上审批规则，例如只要 shell 需要审批：`{"location":{"directory":"<工作区>"},"model":{"providerID":"innoscale","id":"<模型>"},"permissions":[{"action":"shell","resource":"*","effect":"ask"}]}`。回复审批的请求体是 `{"decision":"once|always|reject"}`。

`GET /api/config`、`/api/provider`、`/api/provider/{id}`、`/api/model`、`/api/model/default` 返回的 provider 设置里，这个 pin 去掉了 `apiKey` 和 `tls`（pin 补丁，见 §6）：其余字段原样保留，官方 App、TUI 和 SDK 都不读这两项。

`GET /api/model` 只提供 Relay 的那一个模型（`innoscale/<模型 ID>`，默认 `innoscale-relay`），`/api/model/default` 就是它，带写明的上下文和输出上限：OpenCode 自带的 provider 在镜像的配置里被策略关掉，会话选不到它们的模型（选了答 404，或落回默认模型）。运行时启动后的一两秒内目录还在装载，这两个接口可能先答空、或短暂列出别的模型名，客户端等 Relay 的模型出现再读。

内置工具名：`read`、`write`、`edit`、`glob`、`grep`、`shell`、`webfetch`、`websearch`、`question`、`skill`、`subagent`、`execute`（审批规则里的 `action` 用这些名字；v1 的 `bash`、`list` 在这个 pin 里不存在）。

## 5. 需要 WebSocket 或二进制流升级的路由

| 方法 | 路径 | operationId | 说明 |
|---|---|---|---|
| GET | `/api/experimental/browser/tunnel` | experimental.browser.tunnel | Open a browser attachment binary stream tunnel |
| GET | `/api/experimental/client-mcp` | experimental.mcp.client | Attach client MCP server |
| POST | `/api/experimental/client-mcp/token` | experimental.mcp.client.token | Create client MCP WebSocket token |
| GET | `/api/experimental/machine/link` | experimental.machine.link | Connect a machine |
| GET | `/api/experimental/persistent-pty/{ptyID}/connect` | experimental.persistentPty.connect | Connect to a persistent PTY |
| POST | `/api/experimental/voice/session` | experimental.voice.session | Create voice session |
| GET | `/api/pty/{ptyID}/connect` | pty.connect | Connect to PTY session |
| POST | `/api/pty/{ptyID}/connect-token` | pty.connect.token | Create PTY WebSocket token |

官方 App 的内置终端依赖 PTY 的 WebSocket；Gateway 不升级这些连接时终端不可用，其余功能不受影响。

## 6. Gateway 不应转发的路由

### 运行时自己挡住的

下面几条是这个 pin 的补丁和镜像做到的，Gateway 原样转发也绕不过去；`smoke` 每次都会逐条复核。围栏外会话的那几行，冒烟先让一个不带围栏的运行时把会话存进数据目录，再在带围栏的运行时上复核；补丁自带的测试 `packages/server/test/perimeter.test.ts`（路径里的、查询串和请求体里的会话、配对、worktree 的名字和项目的规范目录都在里面）构建镜像时逐条跑。

| 什么 | 结果 |
|---|---|
| `GET /api/config`、`/api/provider*`、`/api/model*` | provider 设置里没有 `apiKey`、`tls`。上游原样返回沙箱的 Relay 凭证，而官方 App 一加载就会请求这三组路由 |
| `location[directory]`、`x-opencode-directory` 指向工作区之外 | `404 LocationNotFoundError`，与不存在的目录一样。上游允许任何目录，文件路由（`/api/fs/read/*` 等）便成了运行用户可读文件的读取器，密码文件、配置文件都在其中 |
| 指向工作区内的符号链接，目标在外面 | 同上 `404`：两侧都先解析真实路径 |
| `POST /api/session`、`POST /api/experimental/session/import` 请求体里的 `location.directory`，`POST /api/session/{id}/move` 请求体里的 `directory` 指向外面 | `404 LocationNotFoundError`（这三条路由原先不声明它；补丁把它加进了声明，上文的 OpenAPI 表仍来自上游原文件）。会话路由的目录取自请求体，不经过上面那条检查 |
| `POST /api/worktree` 把新 worktree 的父目录指到外面 | `WorktreeError: Invalid worktree directory`。按解析符号链接后的真实路径判断 |
| `POST /api/worktree` 的 `name` 带 `..` | 同上 `WorktreeError`。上游把 name 原样接到父目录后面，带 `../..` 就把项目的一份检出写到运行用户能写的任何地方，越过围栏；现在 worktree 只建在它的父目录之下，有没有围栏都一样 |
| `PATCH /api/project/{id}` 把项目的规范目录（worktree 从它检出）改到工作区之外 | `404 ProjectNotFoundError`，与不存在的项目一样 |
| `POST /api/pair`、`/auth/connect/{code}`（配对） | `403 ForbiddenError`，不发配对码，也就换不到令牌。上游用一次性码换出的会话令牌有效 30 天、用服务密码签名，而服务进程运行期间密码不换：拿着几秒钟 Ticket 的客户端等于换到了一个月的凭证 |
| `GET /api/fs/list` 的 `path` 指向工作区之外 | `404 FileNotFoundError`。上游不约束这个参数，请求能列出运行用户可读的任何目录 |
| `POST /api/experimental/fs/write` 的 `path` 指向工作区之外 | `404 FileNotFoundError`。上游有意不约束它，请求能改写运行时自己的配置；现在只能写进工作区和运行时的临时目录，App 把用户附带的文件暂存在那里（这个 `404` 只写在 pin 自己的 OpenAPI 文件里，本文的表来自上游原文件） |
| 提示词的 `files[].uri` 指向工作区之外的 `file:` URL | `400 InvalidRequestError`，`Unable to read attachment`。上游由服务端读出这个文件发给模型，附上配置文件就把 Relay 凭证发给了模型，也写进了会话历史 |
| 位置在围栏之外的会话 | 凡路径里带会话 ID 的路由（该 pin 的 API 里共 50 个）一概 `404 LocationNotFoundError`，也不能以它为父新建子会话：它的消息、上下文、导出、日志、终端、删除，都一样。这样的会话只可能来自加围栏之前保存的数据 |
| 用查询串或请求体指名围栏外的会话：`GET /api/experimental/artifacts?sessionID=`（和创建路由的请求体）、`POST /api/experimental/automation`，以及自动化的列表和管理路由 | 一律答「不存在」（`404`），和路径里指名它一样；不带会话也不带目录的自动化请求 `400 InvalidRequestError`（上游会在家目录里跑它）。上游这几处不问围栏（补丁 0010） |
| `GET /api/experimental/session/stats` | 只统计围栏之内的会话。上游把库里的每个会话都算进去，加围栏之前保存在别处的也在内（补丁 0010） |
| `POST /api/session` 不带目录、不带父会话，而服务进程的工作目录在围栏之外 | `404 LocationNotFoundError`。上游把会话建在服务的工作目录里，不问围栏；镜像在 `/workspace` 里启动服务，所以只有宿主自己在别处启动它才遇得到（补丁 0010） |
| `GET /api/info` | 不带 `hostname` 和 `urls`，路由就绪之前的 `503` 应答里也不带。上游在这里返回运行时自己的主机名和监听地址，而浏览器是必须拿到这条路由的 |
| `POST /api/debug/heap-dump?directory=<工作区>` | heap dump 是服务进程的内存，里面有 Relay 凭证；写进工作区就能经文件路由读回。有围栏时它固定写日志目录 |
| 不传服务密码 | 上游随机生成一个，只留在服务进程的内存里；上游原本还把它打印到标准输出，pin 的补丁去掉了这一行，读沙箱日志的人也就拿不到。沙箱里的一切都以同一个用户运行，Broker 传入的密码（文件或变量）agent 工具和终端都读得到；不传就没有可读的 |

围栏的根是 `INNOSCALE_WORKSPACE_DIR`（镜像默认 `/workspace`）和 `<数据目录>/worktree`。App 在 git 项目上新建会话时默认建 worktree，就在后一个根下。凡是按路径判断的地方（文件路由、写入、附件、新 worktree 的父目录），工作区内的符号链接按它指向的真实位置算：指向外面的，就是外面。

镜像还做一件事：挂进来的工作区通常不归运行用户所有（在宿主机上克隆后交过来），git 会因此拒绝工作。入口脚本让 git 信任所有目录，否则运行时把检出当成普通目录，App 新建会话时的 worktree 流程会失败，agent 跑的每一条 git 命令也一样。

### 不应转发

该 pin 的 API 共 195 个接口，下面把它们分完：要么是 §4 的关键路由，要么在下面三张表里，每个接口只在一处。

这些要么能绕开控制面的凭证，要么会把沙箱连到别处。是否放行由控制面决定，这里只列出事实。同一个前缀下只读的接口（方法一栏为「全部」时没有例外）不在此列，在下面的普通路由里。写别的路径到同一个接口是到不了的（§2）：按规范化后的路径匹配，不在下表路径上的请求不转发。

| 前缀 | 拦截的方法 | 原因 | 接口 |
|---|---|---|---|
| `/api/pair` | 全部 | 配对：用一次性码换会话令牌，等于绕过控制面发放的凭证。有围栏时运行时自己也答 `403`（见上） | POST (1) |
| `/auth/connect` | 全部 | 配对链接的落地页，同上 | GET (1) |
| `/api/credential` | 全部 | 各模型厂商的凭证库 | GET, POST, DELETE, PATCH, POST (5) |
| `/api/integration` | POST, PUT, PATCH, DELETE | 连接厂商账号：用 key 或 OAuth 换令牌。只读的列表和详情是 App 的普通路由，它一加载就读 | POST, DELETE, POST, POST, POST, DELETE, POST (7) |
| `/api/experimental/integration` | 全部 | 同上，加 wellknown 集成 | POST (1) |
| `/api/debug` | 全部 | 调试与性能剖析接口：heap dump 是服务进程的内存 | POST, DELETE, GET (3) |
| `/api/experimental/machine` | 全部 | 把别的机器挂成执行节点 | GET, POST, DELETE, GET (4) |
| `/api/experimental/browser/tunnel` | 全部 | 浏览器隧道升级 | GET (1) |
| `/api/experimental/push` | 全部 | 移动端推送订阅 | GET, DELETE, PATCH, PUT, DELETE, PUT, DELETE, PUT, PUT (9) |
| `/api/experimental/space` | 全部 | 客户端之间经运行时同步的键值空间，为别的客户端准备的 | POST, POST, POST, POST, POST (5) |

### 转发前需要控制面决定

这些能在 agent 循环之外执行、起进程或改配置。官方 App 的部分功能会用到其中一些（终端、后台 shell 命令），转发前需要控制面逐条决定；它一加载就会调用的那些只读接口（集成列表、shell 列表、自动化列表、会话的终端列表、会话目标）不在这里，在普通路由里。

| 接口 | 能做什么 |
|---|---|
| `POST /api/experimental/automation` | 定时或按事件执行提示词、代码或 shell 命令（列表和详情是只读的，列为普通路由） |
| `DELETE /api/experimental/automation/{automationID}` | 定时或按事件执行提示词、代码或 shell 命令（列表和详情是只读的，列为普通路由） |
| `POST /api/experimental/automation/{automationID}/pause` | 定时或按事件执行提示词、代码或 shell 命令（列表和详情是只读的，列为普通路由） |
| `POST /api/experimental/automation/{automationID}/resume` | 定时或按事件执行提示词、代码或 shell 命令（列表和详情是只读的，列为普通路由） |
| `GET /api/experimental/client-mcp` | 把浏览器一侧的 MCP 服务器接给 agent |
| `POST /api/experimental/client-mcp/token` | 把浏览器一侧的 MCP 服务器接给 agent |
| `PATCH /api/experimental/config` | 改全局运行时配置：provider、审批规则都能改。provider 的地址也在其中，改了之后模型请求（带着 Relay 凭证）就发往别处 |
| `POST /api/experimental/generate` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `POST /api/experimental/generate/decisions` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `POST /api/experimental/generate/image` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `POST /api/experimental/generate/text` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `POST /api/experimental/generate/video` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `GET /api/experimental/generate/video/{id}` | 不经会话直接调用模型（文本、图片、视频、判断）：计入成本，不留会话记录 |
| `DELETE /api/experimental/mcp/{server}` | 增删、连接 MCP 服务器：以运行用户起进程，或连到别处 |
| `PUT /api/experimental/mcp/{server}` | 增删、连接 MCP 服务器：以运行用户起进程，或连到别处 |
| `POST /api/experimental/mcp/{server}/connect` | 增删、连接 MCP 服务器：以运行用户起进程，或连到别处 |
| `POST /api/experimental/mcp/{server}/disconnect` | 增删、连接 MCP 服务器：以运行用户起进程，或连到别处 |
| `DELETE /api/experimental/persistent-pty/{ptyID}` | 持久伪终端 |
| `GET /api/experimental/persistent-pty/{ptyID}` | 持久伪终端 |
| `PUT /api/experimental/persistent-pty/{ptyID}` | 持久伪终端 |
| `GET /api/experimental/persistent-pty/{ptyID}/connect` | 持久伪终端 |
| `POST /api/experimental/persistent-pty/{ptyID}/connect-token` | 持久伪终端 |
| `GET /api/experimental/persistent-pty/{ptyID}/snapshot` | 持久伪终端 |
| `POST /api/experimental/persistent-pty/handoff` | 持久伪终端 |
| `POST /api/experimental/persistent-pty/shutdown` | 持久伪终端 |
| `POST /api/experimental/session/{sessionID}/terminal` | 在会话里起持久伪终端（列出和读取是只读的，列为普通路由） |
| `POST /api/experimental/voice/session` | 用服务端的凭证建立语音会话 |
| `POST /api/location/reload` | 重载配置 |
| `DELETE /api/permission/saved/{id}` | 修改或删除持久化的放行规则 |
| `PATCH /api/permission/saved/{id}` | 修改或删除持久化的放行规则 |
| `POST /api/plugin/check` | 检查插件更新 |
| `POST /api/plugin/update` | 更新插件包，更新后的插件会以代码运行 |
| `PATCH /api/project/{projectID}` | 改项目的规范目录和启动脚本：脚本在下一次建 worktree 时以运行用户执行，不经模型、不触发审批 |
| `GET /api/pty` | 伪终端 |
| `POST /api/pty` | 伪终端 |
| `DELETE /api/pty/{ptyID}` | 伪终端 |
| `GET /api/pty/{ptyID}` | 伪终端 |
| `PUT /api/pty/{ptyID}` | 伪终端 |
| `GET /api/pty/{ptyID}/connect` | 伪终端 |
| `POST /api/pty/{ptyID}/connect-token` | 伪终端 |
| `PUT /api/session/{sessionID}/environment` | 替换会话里 shell 命令的环境变量 |
| `POST /api/session/{sessionID}/generate` | 用会话的上下文直接调用模型生成一段文字，不计入会话历史 |
| `POST /api/session/{sessionID}/shell` | 在会话的目录里起 shell 命令，不经模型、不触发审批 |
| `POST /api/shell` | 起 shell 命令，不经模型、不触发审批（列表、详情和输出是只读的，列为普通路由） |
| `DELETE /api/shell/{id}` | 起 shell 命令，不经模型、不触发审批（列表、详情和输出是只读的，列为普通路由） |
| `POST /api/vcs/init` | 在工作区初始化版本库 |
| `POST /api/websearch` | 直接发起网页搜索 |

### 其余：App 的普通路由

共 90 个接口，按路径分组，方法缩写 G/P/U/D/A 对应 GET/POST/PUT/DELETE/PATCH。运行时的围栏对它们同样生效。

| 路径 | 方法 | operationId |
|---|---|---|
| `/api/agent/{agentID}` | G | agent.get |
| `/api/command` | G | command.list |
| `/api/config/shell` | G | config.shells |
| `/api/experimental/artifacts` | G P | experimental.artifacts.list<br>experimental.artifacts.create |
| `/api/experimental/artifacts/{artifactID}` | D G A | experimental.artifacts.delete<br>experimental.artifacts.get<br>experimental.artifacts.update |
| `/api/experimental/artifacts/{artifactID}/view/*` | G | experimental.artifacts.view |
| `/api/experimental/artifacts/providers` | G | experimental.artifacts.providers |
| `/api/experimental/automation` | G | experimental.automation.list |
| `/api/experimental/automation/{automationID}` | G | experimental.automation.get |
| `/api/experimental/blob/{id}` | G | experimental.blob.get |
| `/api/experimental/flag` | G | experimental.flag.get |
| `/api/experimental/fs/watch` | D P | experimental.fs.unwatch<br>experimental.fs.watch |
| `/api/experimental/fs/write` | P | experimental.fs.write |
| `/api/experimental/job` | G | experimental.job.list |
| `/api/experimental/job/{id}/cancel` | P | experimental.job.cancel |
| `/api/experimental/media/{hash}` | G | experimental.media.get |
| `/api/experimental/migration/v1` | G | experimental.migration.v1.status |
| `/api/experimental/session/{sessionID}/instructions/entries` | G | experimental.session.instructions.entry.list |
| `/api/experimental/session/{sessionID}/instructions/entries/{key}` | D U | experimental.session.instructions.entry.remove<br>experimental.session.instructions.entry.put |
| `/api/experimental/session/{sessionID}/log` | G | experimental.session.log |
| `/api/experimental/session/{sessionID}/skill` | P | experimental.session.skill |
| `/api/experimental/session/{sessionID}/terminal` | G | experimental.persistentPty.list |
| `/api/experimental/session/{sessionID}/terminal/read` | G | experimental.persistentPty.read |
| `/api/experimental/session/{sessionID}/wait` | P | experimental.session.wait |
| `/api/experimental/session/import` | P | experimental.session.import |
| `/api/experimental/session/stats` | G | experimental.session.stats |
| `/api/experimental/skill/{skillID}/file/*` | G | experimental.skill.file |
| `/api/experimental/usage/limits` | G | experimental.usage.limits |
| `/api/experimental/voice/models` | G | experimental.voice.models |
| `/api/form` | G | form.list |
| `/api/fs/find` | G | fs.find |
| `/api/integration` | G | integration.list |
| `/api/integration/{integrationID}` | G | integration.get |
| `/api/integration/{integrationID}/connect/command/{attemptID}` | G | integration.command.status |
| `/api/integration/{integrationID}/connect/oauth/{attemptID}` | G | integration.oauth.status |
| `/api/mcp` | G | mcp.list |
| `/api/mcp/resource` | G | mcp.resource.catalog |
| `/api/model/default` | G | model.default |
| `/api/permission/request` | G | permission.request.list |
| `/api/permission/saved` | G | permission.saved.list |
| `/api/plugin` | G | plugin.list |
| `/api/plugin/gui` | G | plugin.gui |
| `/api/provider/{providerID}` | G | provider.get |
| `/api/reference` | G | reference.list |
| `/api/rpc/{rpcID}/{method}` | P | rpc.call |
| `/api/session` | G | session.list |
| `/api/session/{sessionID}/agent` | P | session.switchAgent |
| `/api/session/{sessionID}/background` | P | session.background |
| `/api/session/{sessionID}/command` | P | session.command |
| `/api/session/{sessionID}/compact` | P | session.compact |
| `/api/session/{sessionID}/context` | G | session.context |
| `/api/session/{sessionID}/diff` | G | session.diff |
| `/api/session/{sessionID}/fork` | P | session.fork |
| `/api/session/{sessionID}/form` | G P | session.form.list<br>session.form.create |
| `/api/session/{sessionID}/form/{formID}` | D G | session.form.cancel<br>session.form.get |
| `/api/session/{sessionID}/form/{formID}/reply` | P | session.form.reply |
| `/api/session/{sessionID}/inbox` | G | session.inbox.list |
| `/api/session/{sessionID}/inbox/{inboxID}` | D A | session.inbox.cancel<br>session.inbox.update |
| `/api/session/{sessionID}/message/{messageID}` | G | session.message.get |
| `/api/session/{sessionID}/model` | P | session.switchModel |
| `/api/session/{sessionID}/move` | P | session.move |
| `/api/session/{sessionID}/permission` | P | session.permission.create |
| `/api/session/{sessionID}/permission/{requestID}` | G | session.permission.get |
| `/api/session/{sessionID}/revert` | D | session.revert.clear |
| `/api/session/{sessionID}/revert/commit` | P | session.revert.commit |
| `/api/session/{sessionID}/revert/stage` | P | session.revert.stage |
| `/api/session/{sessionID}/synthetic` | P | session.synthetic |
| `/api/session/{sessionID}/view` | P | session.view |
| `/api/session/active` | G | session.active |
| `/api/shell` | G | shell.list |
| `/api/shell/{id}` | G | shell.get |
| `/api/shell/{id}/output` | G | shell.output |
| `/api/skill` | G | skill.list |
| `/api/vcs` | G | vcs.get |
| `/api/vcs/base` | G | vcs.base |
| `/api/vcs/branch` | G | vcs.branch.list |
| `/api/vcs/diff` | G | vcs.diff |
| `/api/vcs/status` | G | vcs.status |
| `/api/websearch/provider` | G | websearch.providers |
| `/api/worktree` | D G | worktree.remove<br>worktree.list |
| `/api/worktree/refresh` | P | worktree.refresh |

`POST /api/rpc/{rpcID}/{method}` 调的是插件登记的 RPC。这个镜像里只有内置的 `opencode.goal` 登记了一个（`get`，读一个会话的目标），官方 App 每个会话页都会调，所以按普通路由列在这里。控制面经托管文档（`/etc/opencode/opencode.json`）给沙箱加了插件之后，插件登记的 RPC 也就经这条路由调用，届时是否继续放行由控制面决定。

## 7. 与需求文档措辞的差异

- 需求文档写「SSE 出现 `message.part.*`」。在这个 pin 里 `message.part.updated/removed/delta` 只是 schema 里保留的 legacy 定义；冒烟的一整轮对话里**一条都没有出现**，原生的流式事件是 `session.text.delta`、`session.reasoning.delta`、`session.tool.*`、`session.step.*`。验收 I1 建议按这些事件名来判。
- `session.status`、`session.idle` 在这个 pin 里仍然存在，但冒烟的 461 条事件里没有出现；回合生命周期以 `session.execution.started/succeeded/failed/interrupted` 为准。
- `permission.asked`、`permission.replied` 与文档一致，且已实测闭环。
- 拒绝一次审批会让该回合以 `session.execution.interrupted` 结束，而不是 `failed`。
- 需求文档写「浏览器看不到沙箱 OpenCode 地址或密码」。镜像的做法更进一步：Broker 可以根本不设这个密码（§6），浏览器也就无从看到；地址靠 Gateway 同源映射藏住（§2），运行时的 `GET /api/info` 也不再报告它（§6）。
- 需求 §4.3 要 Gateway「支持 `after`/`cursor` 续订」。这个 pin 的事件流没有这两个参数，事件信封里也没有游标（§1），所以续订做不成「从断线处继续收事件」：Gateway 能做、也应当做的是原样透传每一次重新订阅，并让 §1 列出的那几条带游标的资源接口照常可达，由客户端用它们补齐断线期间的变化。官方 App 就是这样工作的；控制面若在 Gateway 之上另有自己的事件通道，`after`/`cursor` 要由那条通道自己实现。

## 附录：全部 195 条路由

| 方法 | 路径 | operationId |
|---|---|---|
| GET | `/api/agent` | agent.list |
| GET | `/api/agent/{agentID}` | agent.get |
| GET | `/api/command` | command.list |
| GET | `/api/config` | config.get |
| GET | `/api/config/shell` | config.shells |
| GET | `/api/credential` | credential.list |
| POST | `/api/credential` | credential.create |
| DELETE | `/api/credential/{credentialID}` | credential.remove |
| PATCH | `/api/credential/{credentialID}` | credential.update |
| POST | `/api/credential/{credentialID}/activate` | credential.activate |
| POST | `/api/debug/heap-dump` | debug.heapDump |
| DELETE | `/api/debug/location` | debug.location.evict |
| GET | `/api/debug/location` | debug.location.list |
| GET | `/api/event` | event.subscribe |
| GET | `/api/experimental/artifacts` | experimental.artifacts.list |
| POST | `/api/experimental/artifacts` | experimental.artifacts.create |
| DELETE | `/api/experimental/artifacts/{artifactID}` | experimental.artifacts.delete |
| GET | `/api/experimental/artifacts/{artifactID}` | experimental.artifacts.get |
| PATCH | `/api/experimental/artifacts/{artifactID}` | experimental.artifacts.update |
| GET | `/api/experimental/artifacts/{artifactID}/view/*` | experimental.artifacts.view |
| GET | `/api/experimental/artifacts/providers` | experimental.artifacts.providers |
| GET | `/api/experimental/automation` | experimental.automation.list |
| POST | `/api/experimental/automation` | experimental.automation.create |
| DELETE | `/api/experimental/automation/{automationID}` | experimental.automation.delete |
| GET | `/api/experimental/automation/{automationID}` | experimental.automation.get |
| POST | `/api/experimental/automation/{automationID}/pause` | experimental.automation.pause |
| POST | `/api/experimental/automation/{automationID}/resume` | experimental.automation.resume |
| GET | `/api/experimental/blob/{id}` | experimental.blob.get |
| GET | `/api/experimental/browser/tunnel` | experimental.browser.tunnel |
| GET | `/api/experimental/client-mcp` | experimental.mcp.client |
| POST | `/api/experimental/client-mcp/token` | experimental.mcp.client.token |
| PATCH | `/api/experimental/config` | experimental.config.update |
| GET | `/api/experimental/flag` | experimental.flag.get |
| DELETE | `/api/experimental/fs/watch` | experimental.fs.unwatch |
| POST | `/api/experimental/fs/watch` | experimental.fs.watch |
| POST | `/api/experimental/fs/write` | experimental.fs.write |
| POST | `/api/experimental/generate` | experimental.generate.textLegacy |
| POST | `/api/experimental/generate/decisions` | experimental.generate.decisions |
| POST | `/api/experimental/generate/image` | experimental.generate.image |
| POST | `/api/experimental/generate/text` | experimental.generate.text |
| POST | `/api/experimental/generate/video` | experimental.generate.video.create |
| GET | `/api/experimental/generate/video/{id}` | experimental.generate.video.get |
| POST | `/api/experimental/integration/wellknown` | experimental.integration.wellknown.add |
| GET | `/api/experimental/job` | experimental.job.list |
| POST | `/api/experimental/job/{id}/cancel` | experimental.job.cancel |
| GET | `/api/experimental/machine` | experimental.machine.list |
| POST | `/api/experimental/machine` | experimental.machine.add |
| DELETE | `/api/experimental/machine/{name}` | experimental.machine.remove |
| GET | `/api/experimental/machine/link` | experimental.machine.link |
| DELETE | `/api/experimental/mcp/{server}` | experimental.mcp.remove |
| PUT | `/api/experimental/mcp/{server}` | experimental.mcp.add |
| POST | `/api/experimental/mcp/{server}/connect` | experimental.mcp.connect |
| POST | `/api/experimental/mcp/{server}/disconnect` | experimental.mcp.disconnect |
| GET | `/api/experimental/media/{hash}` | experimental.media.get |
| GET | `/api/experimental/migration/v1` | experimental.migration.v1.status |
| DELETE | `/api/experimental/persistent-pty/{ptyID}` | experimental.persistentPty.remove |
| GET | `/api/experimental/persistent-pty/{ptyID}` | experimental.persistentPty.get |
| PUT | `/api/experimental/persistent-pty/{ptyID}` | experimental.persistentPty.update |
| GET | `/api/experimental/persistent-pty/{ptyID}/connect` | experimental.persistentPty.connect |
| POST | `/api/experimental/persistent-pty/{ptyID}/connect-token` | experimental.persistentPty.connectToken |
| GET | `/api/experimental/persistent-pty/{ptyID}/snapshot` | experimental.persistentPty.snapshot |
| POST | `/api/experimental/persistent-pty/handoff` | experimental.persistentPty.handoff |
| POST | `/api/experimental/persistent-pty/shutdown` | experimental.persistentPty.shutdown |
| GET | `/api/experimental/push` | experimental.push.get |
| DELETE | `/api/experimental/push/device/{deviceID}` | experimental.push.device.remove |
| PATCH | `/api/experimental/push/device/{deviceID}` | experimental.push.device.update |
| PUT | `/api/experimental/push/device/{deviceID}` | experimental.push.device.register |
| DELETE | `/api/experimental/push/device/{deviceID}/session/{sessionID}` | experimental.push.device.session.remove |
| PUT | `/api/experimental/push/device/{deviceID}/session/{sessionID}` | experimental.push.device.session.set |
| DELETE | `/api/experimental/push/session/{sessionID}` | experimental.push.session.remove |
| PUT | `/api/experimental/push/session/{sessionID}` | experimental.push.session.set |
| PUT | `/api/experimental/push/settings` | experimental.push.settings.set |
| GET | `/api/experimental/session/{sessionID}/export` | experimental.session.export |
| GET | `/api/experimental/session/{sessionID}/instructions/entries` | experimental.session.instructions.entry.list |
| DELETE | `/api/experimental/session/{sessionID}/instructions/entries/{key}` | experimental.session.instructions.entry.remove |
| PUT | `/api/experimental/session/{sessionID}/instructions/entries/{key}` | experimental.session.instructions.entry.put |
| GET | `/api/experimental/session/{sessionID}/log` | experimental.session.log |
| POST | `/api/experimental/session/{sessionID}/skill` | experimental.session.skill |
| GET | `/api/experimental/session/{sessionID}/terminal` | experimental.persistentPty.list |
| POST | `/api/experimental/session/{sessionID}/terminal` | experimental.persistentPty.create |
| GET | `/api/experimental/session/{sessionID}/terminal/read` | experimental.persistentPty.read |
| POST | `/api/experimental/session/{sessionID}/wait` | experimental.session.wait |
| POST | `/api/experimental/session/import` | experimental.session.import |
| GET | `/api/experimental/session/stats` | experimental.session.stats |
| GET | `/api/experimental/skill/{skillID}/file/*` | experimental.skill.file |
| POST | `/api/experimental/space/reset` | experimental.space.reset |
| POST | `/api/experimental/space/subscribe` | experimental.space.subscribe |
| POST | `/api/experimental/space/sync` | experimental.space.sync |
| POST | `/api/experimental/space/unsubscribe` | experimental.space.unsubscribe |
| POST | `/api/experimental/space/write` | experimental.space.write |
| GET | `/api/experimental/usage/limits` | experimental.usage.limits |
| GET | `/api/experimental/voice/models` | experimental.voice.models |
| POST | `/api/experimental/voice/session` | experimental.voice.session |
| GET | `/api/form` | form.list |
| GET | `/api/fs/find` | fs.find |
| GET | `/api/fs/list` | fs.list |
| GET | `/api/fs/read/*` | fs.read |
| GET | `/api/info` | server.info |
| GET | `/api/integration` | integration.list |
| GET | `/api/integration/{integrationID}` | integration.get |
| POST | `/api/integration/{integrationID}/connect/command` | integration.command.connect |
| DELETE | `/api/integration/{integrationID}/connect/command/{attemptID}` | integration.command.cancel |
| GET | `/api/integration/{integrationID}/connect/command/{attemptID}` | integration.command.status |
| POST | `/api/integration/{integrationID}/connect/external` | integration.connect.external |
| POST | `/api/integration/{integrationID}/connect/key` | integration.connect.key |
| POST | `/api/integration/{integrationID}/connect/oauth` | integration.oauth.connect |
| DELETE | `/api/integration/{integrationID}/connect/oauth/{attemptID}` | integration.oauth.cancel |
| GET | `/api/integration/{integrationID}/connect/oauth/{attemptID}` | integration.oauth.status |
| POST | `/api/integration/{integrationID}/connect/oauth/{attemptID}/complete` | integration.oauth.complete |
| GET | `/api/location` | location.get |
| POST | `/api/location/reload` | location.reload |
| GET | `/api/mcp` | mcp.list |
| GET | `/api/mcp/resource` | mcp.resource.catalog |
| GET | `/api/model` | model.list |
| GET | `/api/model/default` | model.default |
| POST | `/api/pair` | server.pair |
| GET | `/api/permission/request` | permission.request.list |
| GET | `/api/permission/saved` | permission.saved.list |
| DELETE | `/api/permission/saved/{id}` | permission.saved.remove |
| PATCH | `/api/permission/saved/{id}` | permission.saved.update |
| GET | `/api/plugin` | plugin.list |
| POST | `/api/plugin/check` | plugin.check |
| GET | `/api/plugin/gui` | plugin.gui |
| POST | `/api/plugin/update` | plugin.update |
| GET | `/api/project` | project.list |
| PATCH | `/api/project/{projectID}` | project.update |
| GET | `/api/provider` | provider.list |
| GET | `/api/provider/{providerID}` | provider.get |
| GET | `/api/pty` | pty.list |
| POST | `/api/pty` | pty.create |
| DELETE | `/api/pty/{ptyID}` | pty.remove |
| GET | `/api/pty/{ptyID}` | pty.get |
| PUT | `/api/pty/{ptyID}` | pty.update |
| GET | `/api/pty/{ptyID}/connect` | pty.connect |
| POST | `/api/pty/{ptyID}/connect-token` | pty.connect.token |
| GET | `/api/reference` | reference.list |
| POST | `/api/rpc/{rpcID}/{method}` | rpc.call |
| GET | `/api/session` | session.list |
| POST | `/api/session` | session.create |
| DELETE | `/api/session/{sessionID}` | session.remove |
| GET | `/api/session/{sessionID}` | session.get |
| PATCH | `/api/session/{sessionID}` | session.update |
| POST | `/api/session/{sessionID}/agent` | session.switchAgent |
| POST | `/api/session/{sessionID}/background` | session.background |
| POST | `/api/session/{sessionID}/command` | session.command |
| POST | `/api/session/{sessionID}/compact` | session.compact |
| GET | `/api/session/{sessionID}/context` | session.context |
| GET | `/api/session/{sessionID}/diff` | session.diff |
| PUT | `/api/session/{sessionID}/environment` | session.environment |
| POST | `/api/session/{sessionID}/fork` | session.fork |
| GET | `/api/session/{sessionID}/form` | session.form.list |
| POST | `/api/session/{sessionID}/form` | session.form.create |
| DELETE | `/api/session/{sessionID}/form/{formID}` | session.form.cancel |
| GET | `/api/session/{sessionID}/form/{formID}` | session.form.get |
| POST | `/api/session/{sessionID}/form/{formID}/reply` | session.form.reply |
| POST | `/api/session/{sessionID}/generate` | session.generate |
| GET | `/api/session/{sessionID}/inbox` | session.inbox.list |
| DELETE | `/api/session/{sessionID}/inbox/{inboxID}` | session.inbox.cancel |
| PATCH | `/api/session/{sessionID}/inbox/{inboxID}` | session.inbox.update |
| POST | `/api/session/{sessionID}/interrupt` | session.interrupt |
| GET | `/api/session/{sessionID}/message` | session.message.list |
| GET | `/api/session/{sessionID}/message/{messageID}` | session.message.get |
| POST | `/api/session/{sessionID}/model` | session.switchModel |
| POST | `/api/session/{sessionID}/move` | session.move |
| GET | `/api/session/{sessionID}/permission` | session.permission.list |
| POST | `/api/session/{sessionID}/permission` | session.permission.create |
| GET | `/api/session/{sessionID}/permission/{requestID}` | session.permission.get |
| POST | `/api/session/{sessionID}/permission/{requestID}/reply` | session.permission.reply |
| POST | `/api/session/{sessionID}/prompt` | session.prompt |
| DELETE | `/api/session/{sessionID}/revert` | session.revert.clear |
| POST | `/api/session/{sessionID}/revert/commit` | session.revert.commit |
| POST | `/api/session/{sessionID}/revert/stage` | session.revert.stage |
| POST | `/api/session/{sessionID}/shell` | session.shell |
| POST | `/api/session/{sessionID}/synthetic` | session.synthetic |
| POST | `/api/session/{sessionID}/view` | session.view |
| GET | `/api/session/active` | session.active |
| GET | `/api/shell` | shell.list |
| POST | `/api/shell` | shell.create |
| DELETE | `/api/shell/{id}` | shell.remove |
| GET | `/api/shell/{id}` | shell.get |
| GET | `/api/shell/{id}/output` | shell.output |
| GET | `/api/skill` | skill.list |
| GET | `/api/vcs` | vcs.get |
| GET | `/api/vcs/base` | vcs.base |
| GET | `/api/vcs/branch` | vcs.branch.list |
| GET | `/api/vcs/diff` | vcs.diff |
| POST | `/api/vcs/init` | vcs.init |
| GET | `/api/vcs/status` | vcs.status |
| POST | `/api/websearch` | websearch.query |
| GET | `/api/websearch/provider` | websearch.providers |
| DELETE | `/api/worktree` | worktree.remove |
| GET | `/api/worktree` | worktree.list |
| POST | `/api/worktree` | worktree.create |
| POST | `/api/worktree/refresh` | worktree.refresh |
| GET | `/auth/connect/{code}` | server.connect |
