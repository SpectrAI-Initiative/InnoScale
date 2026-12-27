# 官方 OpenCode App 构建物：交接需求

**给谁**：uanu2002（Runtime 负责人）。
**来自**：控制面（Xinping-Liu）与前端（encheng）之间已经落地的约定，2026-12-05。
**要交付的东西**：把官方 OpenCode App（上游的 Solid 应用 `@opencode/app`）构建成能被 InnoScale 前端挂进 `#opencode-slot` 的产物，并且能通过 Gateway 驱动真实的 OpenCode 运行时。

这份需求里的每一条都标了来历：**【源码】** 是从上游 2.1.4 的源码读出来的，**【冒烟】** 是对真实运行时跑出来的，**【待定】** 是要等真实构建物第一次跑起来才能定。官方 App 本身还没有通过 Gateway 跑过，所以【源码】的条目在第一轮联调时可能要修正。

## 一页版（可以直接转发）

1. **交付目录** `resource/opencode/dist-app/<pin>/`：`manifest.json`、入口模块 `app.js`、样式，其余资源全部用相对路径。`<pin>` 必须等于运行时镜像的版本，三处要一致：manifest 里的、模块导出的、运行时的。
2. **入口** `app.js` 是 ES 模块，默认导出 `{ pinId, mount(slot, props) }`；`mount` 把官方界面挂进 `slot`，返回卸载函数，卸载函数上可以带 `update(props)`。
3. **参数** `{ server: { type: "http", url: "<绝对地址>/api/opencode" }, sessionId, productSessionId, theme, locale }`。
4. **三条硬规则**：每个请求带请求头 `x-innoscale-session: <productSessionId>`；`server.url` 是绝对地址，原样交给上游的 ServerConnection；不带 OpenCode 密码，登录失效（401）时不弹 App 自己的密码框。
5. **一个必打的补丁**：上游的请求队列按字面量匹配路径（`/api/event` 等），在 `/api/opencode` 这个前缀下全部失效，要改成去掉前缀再比。
6. **怎么验收**：把构建物放到 `apps/web/public/opencode-app/<pin>/`，用和现在冒烟脚本同一条流程逐项过，外加两条——三个 pin 一致、没有任何请求因为缺请求头被 Gateway 拒绝（400）。

细节在下面。

## 1. 交付物

```
resource/opencode/dist-app/2.4.3/
  manifest.json
  app.js            ES 模块
  app.css
  assets/…          字体、图片；全部相对路径
```

`manifest.json`：

```json
{ "pinId": "2.4.3", "version": "<上游版本或构建号>", "entry": { "format": "module", "url": "app.js" }, "css": ["app.css"] }
```

- `pinId` 必须等于目录名。前端会核对三处：manifest 的 `pinId`、模块导出的 `pinId`、控制面报告的运行时版本；任何一处不同都不挂载（需求文档的联调点 I3）。【源码】解析在 `apps/web/src/features/agent-runtime/opencode/manifest.ts`、`load-opencode-app.ts`。
- `css` 写在 manifest 的最外层，前端在挂载前把每个样式表注入一次。
- 资源用相对路径（Vite 的 `base: "./"`）。构建物会被放在 `/opencode-app/<pin>/` 这样的子路径下，写根路径的资源（`/assets/...`）会 404。
- **不要注册 Service Worker**。上游的 Web 入口在生产构建里会注册 `/sw.js`（`packages/app/src/entry.tsx:54-56`），它会接管整个 InnoScale 站点的请求。【源码】
- 目录要进仓库；它不在任何 `.gitignore` 规则里（2026-12-05 用 `git check-ignore` 确认过）。

本地联调时把目录拷到 `apps/web/public/opencode-app/<pin>/`（已被 git 忽略），前端开发服务器会从那里提供它。

## 2. 怎么构建

上游没有"嵌入入口"，需要在 pin 的源码树里加一个入口和一个 Vite 配置，以 ES 模块的形式产出。两个可以照抄的参照：【源码】

- **Web 入口** `packages/app/src/entry.tsx`：`createWebPlatform()`、`ServerConnection.Http`、`PlatformProvider` → `AppBaseProviders` → `AppInterface` 的组合。它缺我们必需的两样：内存路由和会话请求头。
- **桌面入口** `packages/desktop/src/renderer/desktop-app.tsx:63-166`：比 Web 入口多传了一个 `router`（内存路由，`packages/desktop/src/renderer/window/router.tsx`）。

入口大致长这样（**没有构建验证过**，是按源码拼出来的，以实际构建为准）：

```tsx
const web = createWebPlatform(version)
const platform: Platform = { ...web.platform, storage: memoryStorage(), fetch: sessionFetch }
const server: ServerConnection.Http = { type: "http", http: { url: props.server.url } }

render(
  () => (
    <PlatformProvider value={platform}>
      <AppBaseProviders locale={props.locale}>
        <AppInterface canonicalLocalServer={ServerConnection.key(server)} servers={[server]} router={MemoryRouter} />
      </AppBaseProviders>
    </PlatformProvider>
  ),
  host,
)
```

各部分的用意：

| 部分 | 要求 | 为什么 |
|------|------|--------|
| `router` | 传一个内存路由（`AppInterface` 的 `router?: Component<BaseRouterProps>`） | 官方界面自己的路由不能改 InnoScale 页面的地址栏 |
| `storage` | 平台对象上给一个内存版存储（`Platform.storage`，默认是 localStorage） | 上游的存储键（例如 `opencode-color-scheme`）会和 InnoScale 前端的混在一起，也会跨会话保留 |
| `fetch` | 平台对象上覆盖 `fetch`（`Platform.fetch`），见第 4 节 | 上游的 SDK、请求队列、事件流、健康检查都经由它 |
| 主题 | 用 `@opencode/ui/theme` 的 `useTheme()` 把明暗设成 `props.theme`；`update(props)` 和 `props.theme` 变化时跟着变 | 上游把选择记在存储键 `opencode-color-scheme` 里，并写到文档根节点的 `data-color-scheme` 上 |
| 语言 | `AppBaseProviders` 的 `locale`，取 `props.locale` | 上游自带中英文案 |
| 打开的会话 | 挂载后打开 `props.sessionId` 这个会话 | 控制面在用户点"继续对话"时已经建好了它 |

## 3. 收到的参数

```ts
mount(slot: HTMLElement, props: {
  /** Gateway 的基址，绝对地址："<站点源>/api/opencode" */
  server: { type: "http"; url: string }
  /** opencodeSessionId：控制面建好的运行时会话 */
  sessionId: string
  /** 产品会话；每个请求的 x-innoscale-session 请求头的值 */
  productSessionId: string
  theme: "light" | "dark"
  locale: "zh" | "en"
}): () => void & { update?(props: typeof props): void }
```

- `mount(slot, props)` 只往 `slot` 里写；卸载函数把自己挂的东西清干净。
- `sessionId` 是运行时会话的 id（`ses_…`），`productSessionId` 是 InnoScale 的产品会话。Gateway 靠后者找这个会话的目录和权限规则，靠前者核对"这个 OpenCode 会话属于这个产品会话"。两个都要原样使用，不要互相代替。

## 4. 网络规则

官方界面不直接访问 OpenCode。所有请求经 `<站点源>/api/opencode` 进控制面的 Gateway，由 Gateway 换上目录、凭证和规则后转给运行时。所以构建物要满足：

1. **每个请求都带 `x-innoscale-session: <productSessionId>`。** 没有这个请求头，Gateway 一律回 400。【冒烟】
   - 做法是在平台对象上覆盖 `fetch`。上游把 `platform.fetch` 交给请求队列，队列再交给 SDK（`packages/app/src/runtime/server/client.tsx:77`、`api.ts:26-36`），所以 SDK 的全部调用、事件流和健康检查都会带上它。【源码】
   - 上游的队列交给 `fetch` 的是一个 **`Request` 对象**，不是"地址加 init"（`request-queue.ts:119-125`）。覆盖函数要处理 `Request` 对象上的请求头，并且把请求体原样带过去。
   - 在**发请求的那一刻**才取全局 `fetch`（`globalThis.fetch(...)`），不要在模块顶层把它存进变量。InnoScale 前端是在 `mount` 之前才替换页面上的 `fetch` 来观察官方界面的请求的；存了旧引用的构建会绕过它，外壳就看不到网关的故障和恢复。
   - 附件上传不走这条路：它用 `XMLHttpRequest` 直接 `POST /api/experimental/fs/write`（`packages/app/src/composer/attachments/destination.ts:31-61`）。那条路由 Gateway 本来就拒绝，见第 6 节。【源码】
2. **`server.url` 是绝对地址，原样交给上游的 ServerConnection。** 上游的 `normalizeServerUrl` 会给没有协议的值补上 `http://`（`packages/app/src/runtime/server/registry.tsx:16-23`），传 `"/api/opencode"` 会把它当成主机名。上游的 SDK 客户端会把基址的路径前缀保留下来：`<源>/api/opencode` 加上 `api/session/…`（`packages/client/src/promise/generated/client.ts:317-320`）。【源码】
3. **不带 OpenCode 密码。** `http` 对象里只有 `url`，没有 `password`。鉴权靠浏览器对同源请求自动带的登录 cookie，Gateway 认它。用户侧不应该出现任何密码或配对登录墙。
4. **登录失效（401）时不弹 App 自己的密码框。** 单点登录在 InnoScale 这一侧，前端看到 401 会自己带着当前地址去登录入口再回来，并在这之前卸载官方界面。【源码】上游只把请求体是 `{ "_tag": "UnauthorizedError" }` 的 401 当成"未授权"（`packages/client/src/promise/generated/types.ts:2692-2693`），这时会把唯一的服务器标成未授权并显示连接/密码界面（`runtime/server/health.ts:132`、`shell/routes/routes.tsx:90-99`）。Gateway 的 401 不是这个形状，所以按源码推断，上游会把它当成"连不上"而显示自己的重试屏；外壳会盖住它。**【待定】** 第一轮联调确认实际表现；如果要打补丁，目标就是这一处。
5. **每个响应的内容读完**（读完或显式取消都算）。iframe 方式下，外壳是从浏览器的请求记录里得知"网关又回应了"的，而 Chromium 只记录内容被读过的请求；一个拿了状态码就不读内容的构建，外壳看得到它失败、看不到它恢复。同页方式下外壳直接包着 `fetch`，这一条自然满足。
6. **事件流没有回放。** `GET /api/event` 是整台运行时的实时流，第一帧是 `server.connected`，断开期间的事件不会补发。【冒烟】上游自己会重连。

## 5. 必须打的补丁：请求队列的路径匹配

上游的请求队列按**字面量**比较路径：【源码】`packages/app/src/runtime/server/request-queue.ts`

| 位置 | 原样写的判断 | 在 `/api/opencode` 前缀下 |
|------|--------------|---------------------------|
| 第 125 行 | `pathname === "/api/event"` | 实际路径是 `/api/opencode/api/event`，匹配不上 |
| 第 28–30 行 | `isSlowRequest(pathname)`，对照 `slowRequestPaths` | 同样匹配不上 |
| 第 32–34 行 | `method === "POST" && pathname === "/api/worktree"` | 同样匹配不上 |

后果：事件流是一条长连接，本来被排除在并发额度之外，现在会被当成普通请求，长期占掉 4 个并发名额里的 1 个；慢请求和 `POST /api/worktree`（要等几分钟的安装脚本）拿不到它们本该有的超时预算。

改法：比较之前先去掉基址的路径前缀，或者改成按后缀匹配（例如 `pathname.endsWith("/api/event")`）。

## 6. 已知限制

这些不是构建物的问题，是 Gateway 的屏蔽清单和上游行为决定的，构建时知道就好：【源码】

- **Gateway 拒绝的路由**（`apps/api/src/gateway/policy.ts`，回 403）：凭证、配置、调试、配对、插件更新、MCP 写入、改配置，以及不经权限系统就执行命令或写文件的路由（`/api/shell*`、终端 `/api/pty*`、`/api/experimental/fs/write`、`/api/rpc*`），还有连接第三方账号。官方界面碰到它们的地方只有：上传附件到远端服务器、查看或停止后台 shell、设置页里的若干项（终端选择、服务商账号、MCP 开关）、终端。**启动、普通对话不经过任何被屏蔽的路由**。上游对这些调用大多自带失败处理（吞掉或弹提示）。
- **会话列表不是按工作区隔离的。** 官方界面的会话列表读 `GET /api/session`，上游不按 `location[directory]` 过滤，Gateway 目前也没有过滤。【冒烟】结果是列表里会出现不属于当前会话的标题（内容仍然读不到）。多用户上线前控制面要处理，构建物不用管。
- **App 自己的"新会话"。** 用户在官方界面里点"新会话"，会经 Gateway 创建一个新的运行时会话，而 InnoScale 这边没有对应的产品会话记录。【待定】嵌入构建里要不要去掉这个入口，需要前端和 uanu2002 一起定。
- **运行时版本。** 已统一为 **2.4.3**（2026-12-10）：控制面默认值、Gateway 屏蔽清单、冒烟脚本、本地 sidecar 都按 2.4.3 改过，冒烟脚本 0–5 关在真实 OpenCode 2.4.3 上全部通过。构建物目录与 `pinId` 用 `2.4.3`（OpenCode 自己在 `/api/info` 里报的版本，不带 `v`）；线上镜像标签 `v2.4.3-bio3` 只决定拉哪个镜像，pin 由 `SANDBOX_RUNTIME_PIN=2.4.3` 显式给出。

## 7. 验收方式

构建物到了以后，把它放到 `apps/web/public/opencode-app/<pin>/`，用和冒烟脚本同一条流程逐项过：

1. `apps/web` 以 alice 登录（本地夹具，不需要 Keycloak），打开一个会话 → 显示"没有运行中的沙箱"。
2. 点"启动沙箱并继续对话" → 控制面建好运行时会话 → 状态变为就绪 → 官方界面挂进 `#opencode-slot`，并且三个 pin 一致。
3. 在官方界面里提问 → 流式回复 → 触发一次需要审批的命令并批准 → 得到回答 → 打断生效。
4. 控制面的日志里**没有任何请求因为缺 `x-innoscale-session` 被拒绝**（没有 400），也没有弹出 App 自己的密码框。

现在自动化到了哪一步：冒烟脚本第 5 关用 curl 把这条链路（三个端点、Gateway、一轮带审批的真实对话、打断）对真实运行时跑了一遍，135 项全过。【冒烟】浏览器一级有一个按 2.1.4 协议写的探针页面（`apps/api/src/smoke/probe-app/`，没有构建步骤）：它就是第 2、4 节的参照实现，2026-12-05 已经在真实浏览器里把"外壳 → 控制面 → Gateway → 运行时"走通过一遍（`scripts/opencode-smoke.sh browser`，`docs/运维/开发说明.md` 的第 6 关）。真实构建物到了就把它换下来，其余不变。

## 8. 我们这边已经有的

- 控制面的三个端点和 Gateway：接口说明在 `docs/运维/开发说明.md` 的「会话运行时接口」「Gateway」两节。
- 前端外壳这一侧的约定实现：`apps/web/src/features/agent-runtime/opencode/`（`types.ts` 是参数，`server-connection.ts` 是请求头的名字和绝对地址的换算，`bridge.ts` 是主题和语言的消息）。`apps/web/README.md` 的「官方 App」一节是同一份约定的前端表述。
- 两边共用的响应样例：`apps/api/src/testing/fixtures/agent-runtime.json`。
- 冒烟脚本 `scripts/opencode-smoke.sh`（第 5 关）。
- 一个 Solid 写的仿真界面 `apps/web/mock-app/`：它实现的就是这份约定的另一端（接收 `productSessionId`、发请求头），可以当例子看；但它调的是 OpenCode 1.x 的接口，只能配前端的 mock Gateway 用。
