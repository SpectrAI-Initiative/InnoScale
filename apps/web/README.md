# apps/web — InnoScale 前端（Vite + React）

InnoScale 的前端 SPA：登录态、工作区、会话 rail、设置，以及把**官方 OpenCode App** 嵌进工作区页的 `#opencode-slot`。聊天界面本身不自研。对应《InnoScale OpenCode Runtime 改造需求》§4.4、§6.3、§6.3.1。

- 包管理器 npm，Node `>=24`。根目录**不是** npm workspaces，所有命令都带 `npm --prefix apps/web`。
- 根目录的 `tsc` / `eslint` / `vitest` 都跳过 `apps/`，本目录用自己的配置。
- 代码从 `src/` 迁来，`@/…` 路径保持不变；`apps/web` 里没有任何 `next/*` 依赖（`next-themes` 是与框架无关的第三方库）。

## 目录

| 路径 | 内容 |
|------|------|
| `src/app/` | 入口路由、Provider、登录态守卫 `RequireAuth` |
| `src/pages/` | 页面：首页 `/`、`/login`、`/register`、`/workspace/:workspaceId`、`/admin/users` |
| `src/components/`、`src/lib/`、`src/types/` | 从根目录 `src/` 迁来的代码，目录结构与原来一致 |
| `src/i18n/` | `use-intl`（`next-intl` 的底层库）和语言切换 |
| `src/api/` | 控制面接口：会话索引、运行时配置、会话运行时 |
| `src/api/mock/`、`vite.mock.ts` | 本地 mock 控制面 + 有状态的 Agent Gateway 仿真（OpenCode HTTP / SSE 子集、脚本化的一轮对话、按时间触发的异常场景），**只在 `vite` 开发服务器里存在**，不进生产包 |
| `mock-app/` | 仿真版官方 OpenCode 界面（Solid + Tailwind 4），顶替 uanu2002 的构建物；同样只在 mock 模式用，见 [mock-app/README.md](mock-app/README.md) |
| `src/features/agent-runtime/` | Agent 视图：状态机、挂载后的运行时监控、异常卡片（欠费 / 并发上限 / 沙箱回收 / 网关中断）、连接横幅、`#opencode-slot`、pin 角标 |
| `src/features/agent-runtime/opencode/` | 官方 App 的加载约定（manifest → 样式表 → 模块 → 挂载）和与 App 之间的主题 / 语言桥 |
| `src/app/auth-sync.tsx`、`src/lib/auth/` | 登录态保持：定时刷新、401 处理、跨标签页广播、自动重新登录后的提示 |
| `public/opencode-app/<pinId>/` | 本地运行时放官方 App 构建物的位置（不提交） |

## 怎么跑

```bash
npm --prefix apps/web ci

# 1) 不需要任何后端：mock 模式
VITE_API_MOCK=1 npm --prefix apps/web run dev        # http://127.0.0.1:5173

# 2) 连控制面（apps/api，默认 8787）
npm --prefix apps/web run dev

# 3) 控制面还没部署时，先连现有的 Next 应用（3000）
WEB_API_PROXY_TARGET=http://127.0.0.1:3000 npm --prefix apps/web run dev
```

PowerShell 写环境变量：`$env:VITE_API_MOCK = "1"; npm --prefix apps/web run dev`。

真实的 Keycloak 登录只在 Nginx gateway 后面能走通（回调地址是正式域名），本地单独起 `vite` 时请用 mock 模式。`WEB_AUTH_PROXY_TARGET` 可以把 `/auth` 代理到 Keycloak，但解决不了回调域名的问题。

生产形态是 `vite build` 出来的静态目录，由 Nginx 托管：`/` 走静态文件（深链接要回退到 `index.html`），`/api` 反代控制面，`/opencode-app` 托管官方 App 构建物。**这部分 Nginx / Compose 配置还没做**，见文末。

## 校验

```bash
npm --prefix apps/web run typecheck   # tsc -b（逐个项目检查；以前的 tsc --noEmit 在这份配置下其实什么都没查）
npm --prefix apps/web run lint        # 0 错误；6 个警告是根仓对同一批文件本来就有的
npm --prefix apps/web test            # Vitest，20 个文件 243 个用例；其中 control-plane-contract.test.ts 读控制面的样例文件，两个包要都在
npm --prefix apps/web run build       # tsc -b && vite build
npm --prefix apps/web run build:mock-app   # 手工重建仿真界面；平时不用，dev 服务器首次请求时会自己构建
```

## 开关与环境变量

前端读的都是 `VITE_*`（编译进包）。服务端专用的两个变量没有 `VITE_` 前缀，只在 `vite.config.ts` 里用。

| 变量 | 默认 | 说明 |
|------|------|------|
| `VITE_AGENT_RUNTIME` | `legacy` | `AGENT_RUNTIME` 的构建期兜底：`legacy` 或 `opencode`。控制面的 `/api/agent-runtime/config` 存在时以它为准，不用重新构建就能切 |
| `VITE_API_MOCK` | 关 | `1` 时启用本地 mock。生产构建里设置它会直接报错 |
| `VITE_MOCK_RUNTIME_SCENARIO` | `ok` | mock 的默认场景，见下表 |
| `VITE_MOCK_APP_FORMAT` | `iframe` | 仿真界面用哪种构建挂进页面：`iframe`（整页，放进同源 iframe）或 `module`（同页挂载）。地址里加 `?app=module` 可临时切换 |
| `VITE_OPENCODE_GATEWAY_URL` | `/api/opencode` | Agent Gateway，必须同源 |
| `VITE_OPENCODE_APP_BASE_URL` | `/opencode-app` | 官方 App 构建物的根路径，必须同源 |
| `VITE_LEGACY_APP_URL` | 无 | 过渡期旧版 Next 应用的地址；legacy 模式的提示里会给出链接 |
| `VITE_SUPPORT_EMAIL`、`VITE_APP_VERSION` | — | 设置页显示的联系邮箱和版本号 |
| `WEB_API_PROXY_TARGET` | `http://127.0.0.1:8787` | 开发服务器把 `/api` 代理到哪里 |
| `WEB_AUTH_PROXY_TARGET` | 不代理 | 设置后把 `/auth` 代理到 Keycloak |

## 本地 mock

mock 模式下，Vite 开发服务器自己应答 `/api/*` 和 `/opencode-app/*`，包括 `/api/auth/oidc/start` 这样的页面跳转，所以登录链路可以完整走一遍（点「退出登录」后看到的是仿真版 Keycloak 登录页，点一下「登录」回到原来的页面）。它由三样东西组成：控制面仿真（登录、会话索引、运行时接口）、Agent Gateway 仿真（OpenCode 的 HTTP + SSE 接口子集，带一轮脚本化的对话：提问 → 思考 → 工具调用请求授权 → 执行 → 流式回复 → 空闲）和一个仿真版官方界面（`mock-app/`）。三者都只在开发服务器里存在。

在**任意页面地址后加 `?mock=<场景>`** 即可切换场景，不用重启，例如 `http://127.0.0.1:5173/workspace/ws_demo?mock=quota`。切换场景时，仿真服务器会把上一个场景留下的状态和计时器清掉，从头上演（已经起来的沙箱保留，所以还开着的页面在网关恢复后找得回自己的会话）；所有打开的页面共用这一份状态，所以在第二个标签页里换场景也会影响第一个。`?app=iframe|module` 选择仿真界面怎么挂进页面（默认 `iframe`），可以和 `?mock=` 写在一起。仿真界面在 dev 服务器第一次被请求时自动构建到 `.mock-app/`（已 gitignore），不到一秒，源码没变就复用。

| 场景 | Agent 区域显示 |
|------|------|
| `ok` | 运行时就绪，仿真界面挂进 `#opencode-slot`，可以完整对话（授权选「允许一次 / 总是允许 / 拒绝」、停止） |
| `cold` | 「没有运行中的沙箱」；点按钮后经历 starting → restoring → 就绪 |
| `quota` | 并发上限卡片，列出正在运行的会话，可以直接切过去（HTTP 429） |
| `billing` | Billing 拒绝：欠费卡片（HTTP 402，响应体带 `billing` 块） |
| `billing-midway` | 对话进行到 25 秒时账户被停：官方界面被卸载，换成带「已欠费 X 天 X 小时」的欠费卡片；点「已处理，继续对话」后沙箱重新拉起、历史仍在 |
| `session-expiry` | 对话进行到 25 秒时登录失效：官方界面自己的密码框最多闪现约 2 秒就被卸载，自动重新登录（单点登录会话还在）后回到原会话并提示「登录已过期，已重新登录」 |
| `sandbox-recycled` | 对话进行到 30 秒时沙箱被回收：「沙箱已回收」卡片 → 启动沙箱 → 恢复中 → 重新挂载，上游的「无法连接」屏不会露出来 |
| `gateway-down` | 控制面正常，但网关把连接直接断开：连续 3 次没有回应后出现「与 Agent 网关的连接中断」遮罩，盖住官方界面的重试屏，界面本身不卸载；网关恢复（比如在第二个标签页里把场景切回 `ok`）后，遮罩在 1 秒左右自动消失，对话接着用 |
| `forbidden` | 跨租户被拒（HTTP 403） |
| `failed` | 运行时启动失败（HTTP 500） |
| `unavailable` | 控制面接口还没上线（HTTP 404） |
| `app-missing` | 运行时在跑，但官方 App 构建物还没发布 |
| `pin-mismatch` | 官方 App 与运行时不是同一个 pin（仿真界面另有一个别名 pin `mock-v2`） |
| `legacy` | `AGENT_RUNTIME=legacy` 的提示和旧版入口链接 |

另外两个不在场景表里的状态：浏览器断网时对话区上方出现「网络已断开」横幅，界面保持不动，恢复后自动消失；在另一个标签页退出登录，本页会立刻回到登录入口并带上回跳地址。重新登录后的那条提示只在「登录在用户使用期间失效」时出现：未登录时新打开的页面登录后不提示，在别的标签页退出登录后本页重新登录也不提示。

仿真界面不追求和上游像素一致，它复刻的是上游官方界面的**结构**和**会出事的地方**：整页应用、根节点上的主题属性、根路径写的资源地址、挂到 `body` 的弹窗、全局快捷键、启动时的健康检查、自己的密码框和「无法连接，正在重试」屏。目的是验证外壳兜不兜得住。真实的原生渲染只能等 uanu2002 的构建物到了再验收。

## 与其它三条线的接口

### 控制面（Xinping-Liu）

三个端点**已实现**（`apps/api`，接口说明在 `docs/开发说明.md` 的「会话运行时接口」）。遇到比这套前端更旧的控制面时它回 404：配置退回构建期值；会话运行时显示「接口尚未就绪」并给出重试。前端这边的实现位置 `src/api/runtime-config.ts`、`src/api/opencode-runtime.ts`，都标了 `contract(xinping-liu)`。

| 端点 | 用途 |
|------|------|
| `GET /api/agent-runtime/config` | 可选。返回 `{ agentRuntime, opencodeGatewayBaseUrl, opencodeAppBaseUrl, activePin }`。404 视为「还没上线」 |
| `GET /api/workspaces/:workspaceId/agent-sessions/:sessionId/runtime` | 查会话运行时状态。界面挂上之后前端每 10 秒问一次，所以它只读映射表，不启动任何东西 |
| `POST` 同一路径，body `{ intent }` | `intent: "open"` **不得**为冷会话起沙箱；`intent: "continue"` 才绑定会话并建好第一个运行时会话 |

响应 `AgentRuntimeInfo`：`{ productSessionId, opencodeSessionId, runtimePin, gatewayBaseUrl, state, progress, error, billing }`，`billing` 可选（见下）。控制面现在只会答 `cold` 和 `ready`；`starting` / `restoring` 等 Broker 接入后才会出现，前端对它们的处理（每 1.5s GET 一次直到终态，最长等 90 秒）已经就位。`ready` 一定带 `runtimePin` 和 `opencodeSessionId`，前端才会挂官方界面。

错误：429 = 并发上限，402 = Billing 拒绝，403 = 不允许（别人的会话、不存在的会话、不存在的工作区都是这一个答案，不泄露存在性），401 = 未登录，503 = 历史存储或运行时暂时不可用（带 `code: "failed"`，不是对会话的判断）。响应体里的 `code` 字段优先于状态码。

**响应样例两边共用一个文件**：`apps/api/src/testing/fixtures/agent-runtime.json`。控制面的测试断言真实响应与它逐字段一致；前端的 `src/api/control-plane-contract.test.ts` 把它喂给真实的请求客户端、解析函数和错误分类。改任何一边的形状都要改这个文件。

**运行中监控。** 官方界面挂上之后，前端每 10 秒 `GET` 一次运行时接口（页面不可见时暂停，窗口回到前台、重新获得焦点、网络恢复时立刻补查）。所以这个 GET 要足够轻，并且和 POST 一样受登录态保护；单次 GET 最多等 15 秒，没有回应算一次失败的检查，不会卡住后面的复查。前端还会从官方界面自己的请求里提前发现异常（见下节），但**只有控制面的回答才会改变界面**：看到 401 / 402 / 429 这类回答，只是触发一次立刻复查；连续 3 次完全没有回应，才在界面上盖一层「与 Agent 网关的连接中断」遮罩（界面不卸载，遮罩上有「再试一次」），之后第一次得到回应的请求会让它自动消失。

**`billing` 块**（`contract(xinping-liu)`，这次新增）。402 的响应体，以及运行时 GET 的 200 响应体里都可以带：

```json
"billing": {
  "status": "suspended",
  "reason": "overdue",
  "balance": "-12.40",
  "currency": "CNY",
  "since": "2026-12-01T07:40:00.000Z",
  "retainedUntil": "2026-12-29T14:40:00.000Z",
  "rechargeUrl": "/workspace/ws_demo?view=settings"
}
```

`status` 必填（`insufficient` 余额不足 / `suspended` 已停用），其余可选。`since` 是欠费开始时间，卡片据此算「已欠费 X 天 X 小时」；`retainedUntil` 是执行现场保留期限；`rechargeUrl` 只接受同源路径或 http(s) 的绝对地址，其它值会被丢掉。账户被停用时，控制面对 `continue` 回 402 加这一块，前端卸载界面换成欠费卡片；Billing 接入后运行时 GET 也可以这样回 402，前端的处理是同一套。用户处理完点「已处理，继续对话」，前端发 `intent: "continue"`。解析在 `src/api/opencode-runtime.ts`。

**`quota` 块。** 429 的响应体可以带 `quota: { limit: 2, active: [{ productSessionId, name }] }`，卡片会列出正在占用的会话，点一下直接切过去。

**登录失效。** 运行时接口或网关回 401 时，前端带着当前地址去登录入口再回来。需要 `/api/auth/oidc/start` 在单点登录会话还在时直接 302 回来（现在的行为），这一趟用户才无感；`GET /api/auth/me` 现在每 10 分钟会被前端请求一次，顺带触发服务端的滑动续期。

会话列表、重命名、删除等沿用现有路由 `/api/workspaces/:id/agent-sessions/**`，数据仍来自 COS。

### 官方 App（uanu2002）

**完整的需求在 [`docs/OpenCode-App构建物交接.md`](../../docs/OpenCode-App构建物交接.md)**（交付目录、怎么从上游源码构建、参数、网络规则、必须打的补丁、验收方式），开头有一段可以直接转发的版本。这一节是同一份约定的摘要。

前端不 import `resource/opencode`。每个 pin 发布一个目录，放在 `opencodeAppBaseUrl/<pinId>/`（生产由 Nginx 托管；本地放到 `apps/web/public/opencode-app/<pinId>/`），里面至少有：

```json
// manifest.json
{ "pinId": "v2.4.2", "version": "v2.4.2", "entry": { "format": "module", "url": "app.js" }, "css": ["app.css"] }
```

`app.js` 是 ES 模块，默认导出 `{ pinId, mount(slot, props) }`，`mount` 把官方 App（Solid `render`）挂进 `slot` 并返回卸载函数；`css` 里的样式表会在挂载前注入一次，**写在整个 manifest 的最外层**。`props` 是 `{ server: { type: "http", url: "http://<当前源>/api/opencode" }, sessionId, productSessionId, theme, locale }`：`server.url` 是控制面给的 Gateway 地址，**已经是绝对地址**，原样交给上游的 ServerConnection（上游的 `normalizeServerUrl` 会给没有协议的值补 `http://`，传 `"/api/opencode"` 会变成主机名）；`sessionId` 是 `opencodeSessionId`；`productSessionId` 是产品会话，Gateway 靠它找会话的目录和规则。加载器会核对 manifest 的 pin、模块的 pin、运行时的 pin 三者一致（联调点 I3）。

同页挂载走不通时，manifest 可以改成 `{ "format": "iframe", "url": "index.html?session={sessionId}&productSession={productSessionId}&server={server}&theme={theme}&locale={locale}" }`，前端改用同源 iframe（仍然不许指向沙箱），占位符会替换成实际值（`{productSessionId}` 对应地址栏参数 `productSession`）。实现位置 `src/features/agent-runtime/opencode/`，标了 `contract(uanu2002)`。

**主题和语言。** `theme` 取 `light / dark / system`，跟随 InnoScale 的明暗设置（卡通、像素这类皮肤不会作用到官方界面）；`locale` 取 `zh / en`，跟随 InnoScale 的界面语言。同页方式下，变化通过卸载函数上的 `update(props)` 传给 App（可选，没有就只用挂载时的值）；iframe 方式下，前端用 `postMessage` 发 `{ source: "innoscale-shell", type: "theme" | "locale" | "session", ... }`（`session` 消息带 `sessionId` 和 `productSessionId`），App 页面加载后回一声 `{ source: "opencode-app", type: "hello", pinId, version }`，前端拿它核对 pin。两边消息格式的参考实现是 `src/features/agent-runtime/opencode/bridge.ts` 和 `mock-app/src/bridge.ts`，以后者为准对齐。

**两种方式都要满足。** 同源；模块的 `pinId` 等于目录名；`mount(slot, props)` 只往 `slot` 里写，卸载函数把自己挂的东西清干净；**每个请求都带 `x-innoscale-session: <productSessionId>`**，通过平台提供的 `fetch` 加（不带的话 Gateway 回 400；请求队列、健康检查、SDK 调用都走它，附件上传那条 XHR 不走，但那条路由本来就被 Gateway 屏蔽）；**不带 OpenCode 密码**，网关用浏览器的登录 cookie 鉴权；**401 时不要弹自己的密码框**（单点登录在 InnoScale 这一侧，前端会接管并自动重新登录）；连不上网关时的「无法连接，正在重试」屏可以保留，前端会尽快复查并盖住它；**每个请求的响应内容都要读完**（读完、或显式取消都算）——前端是从浏览器的请求记录里得知「网关又回应了」的，而 Chromium 只记录内容被读过的请求，一个拿了状态码就不读内容的构建，前端看得到它失败、看不到它恢复，「连接中断」遮罩就只能靠用户点「再试一次」。同页方式下还要在**发请求的那一刻**才取全局 `fetch`（`globalThis.fetch(...)`），不要在模块顶层把它存进变量：外壳是在 `mount` 之前才替换掉它的，存了旧引用的构建会绕过外壳的观察。

**iframe 方式额外要满足。** 页面里所有资源用相对路径（`base: "./"`），因为它会被放在 `/opencode-app/<pinId>/` 这样的子路径下；不要改父页面的地址；不要注册作用域超过自己目录的 Service Worker；从地址栏参数读 `session`、`server`、`theme`、`locale`；弹窗挂在自己的页面里。前端读的是这个 iframe 的请求记录（`PerformanceResourceTiming.responseStatus`），所以有两条限制：还没结束的流式连接不会出现在记录里；被界面自己取消的请求和「没有得到回应」长得一样，连续取消 3 次请求会被短暂当成连接中断（之后任何一次得到回应的请求都会让它消失）。浏览器不支持在请求记录里写状态码时，前端什么也读不到，只剩每 10 秒一次的运行时复查。

**同页方式额外要满足。** 资源不能写根路径（`/assets/...` 在子路径下是 404）；全局快捷键不能抢 InnoScale 的；挂到 `body` 的弹窗会遮住整个 InnoScale 页面，要么接受，要么改成挂进 `slot`。

**这次用仿真界面实测到的同页方式问题**（真实构建物到了要重新确认）：官方界面的样式表会覆盖宿主页面的同名 CSS 变量，`--background`、`--radius`、`--font-sans` 都被改成了官方界面的值，InnoScale 当前页面碰巧没有因此变样；资源写根路径时图标丢失；审批弹窗遮住并挡住了包括左侧导航在内的整个页面。iframe 方式下这三样都不存在，所以**建议真实集成先按 iframe 方式落地**，同页方式等构建物满足上面的条件后再评估。外壳这边的异常卡片、主题同步、登录处理与方式无关，两种方式下是同一套代码。

## 已守住的设计约束

- Agent 交互区只在 `#opencode-slot` 里，由官方 App 负责；前端没有自研的聊天气泡、工具卡片或审批弹窗。
- 运行时出了问题（欠费、并发上限、沙箱回收、登录失效、网关不通）时，由前端把官方界面卸下或盖住，换成自己写的说明卡片；控制面是唯一权威，网络上的偶发失败不会卸载界面。
- 浏览器只连同源的 `/api/opencode`，拿不到沙箱地址和 OpenCode 密码；用户侧没有密码 / pair 登录墙。
- 会话 rail、冷打开、换浏览器只认 COS。前端不再读写对话正文；本地缓存只是服务端列表的副本，拉不到时会明说并提供重试。不会再生成「只在本机存在」的会话。
- 模型密钥不经过前端。

## 还没做的

- **用真实构建物验收原生渲染**：这次的仿真界面只复刻了上游的结构和风险点，官方 OpenCode 界面真实的样式、字体、弹窗只能在 uanu2002 的构建物到了之后，用同一套场景再走一遍。仿真界面调的是 OpenCode **1.x** 的接口（`/global/health`、`message.part.updated` 这些），2.1.4 已经换成 `/api/...` 和另一套事件，所以它只能配 mock Gateway。和真实运行时之间的链路：对运行时这一侧已经用冒烟脚本第 5 关验证过；浏览器一级用另一个探针页面（`apps/api/src/smoke/probe-app/`，按 2.1.4 的协议说话）把这套页面接到真实控制面上走通了（第 6 关）；真实构建物到了再做原生渲染的验收。都在 `docs/开发说明.md`。
- **Nginx / Compose 接入**（切流时做）：静态托管、深链接回退、`/api` 反代控制面、`/opencode-app` 托管。
- **删除旧路径**（波次 4，I7）：`src/app/api/agent/**`、`src/components/agent/**`、`src/lib/agent/agent-stream-manager.ts`、`plugins/`、`bin.innoscale`、`AGENT_RUNTIME=legacy` 分支。现在生产仍走 Next，等真链路验收通过后再删。
- **冷会话的历史记录由谁出图**：文档要求只读 COS 回显，又禁止自研聊天渲染。需要和控制面约定：冷会话时由 Gateway 用 COS 快照直接应答官方 App，这样前端仍然只挂官方 App。当前实现对 `state: "cold"` 只显示「启动沙箱」提示，不渲染历史。
- **旧面板里官方 App 没有对应物的功能**没有迁移，需要产品决定去留：Buddy 陪伴、记忆面板、费用显示、上下文压缩对话框、四种 agent 模式、技能斜杠补全。
- 右侧文件预览（`?file=`）保留可用，但原先由旧聊天面板的「打开文件」触发，现在只能通过地址打开。
- Deep Research、技能库、文献库的数据接口仍由现有 Next 后端提供。
