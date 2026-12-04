# mock-app — 仿真版官方 OpenCode 界面

**只在 mock 模式下用，不进产品包，也不要在业务代码里 import 它。** 它顶替的是 uanu2002 那条线要交付的东西：从上游 OpenCode 源码树构建出来的官方界面。仓库里没有上游源码，npm 上也没有发布，所以在真实构建物到之前，用这个 stand-in 把「外壳 + 官方界面」整条链路在浏览器里跑起来。

它是用 Solid + Tailwind 4 真写的（和上游同一个技术栈），但**不是聊天实现，也不追求和上游像素一致**。它复刻的是上游官方界面的结构和会出事的地方，目的是看外壳兜不兜得住：

| 复刻的东西 | 上游的行为 | 在这里怎么表现 |
|------------|-----------|----------------|
| 整页应用 | 默认自己拥有整个页面 | 根节点撑满高度；`:root` 上定义 `--background`、`--radius`、`--font-sans` 这类通用名字的变量，和宿主页面重名 |
| 主题 | 根节点上的 `data-color-scheme` 属性 | `applyTheme()`；`dark` 变体也挂在它上面 |
| 资源路径 | 字体等写死成 `/assets/...` | 模块构建故意用根路径 `base: "/"`（同页方式下 logo 会 404），页面构建用相对路径 `base: "./"` |
| 弹窗 | 挂到 `body` | 审批弹窗、命令面板、连接状态门都用 `<Portal>` |
| 全局快捷键 | 监听 `keydown` | ⌘K / Ctrl+K 打开命令面板 |
| 启动健康检查 | 连不上就显示「unreachable, retrying」 | `ConnectionGate`：checking → ok / unreachable / refused / password |
| 自己的密码框 | 收到 401 时要求输入服务器密码 | 同上，`password` 阶段；外壳应在此之前把界面卸掉 |
| 根路径字体 | `/assets/*.woff2` | 未复刻（仿真界面不加载字体文件） |

## 两种构建

`build.mjs` 一次构建出两份产物，放在 `apps/web/.mock-app/opencode-app/<pinId>/`（已 gitignore）：

| 产物 | 对应的 manifest | 用途 |
|------|----------------|------|
| `index.html` + `assets/` | `manifest.json`（`format: "iframe"`） | 整页应用，由外壳放进同源 iframe。从地址栏读 `session`、`productSession`、`server`、`theme`、`locale`，用 `postMessage` 和外壳同步主题 / 语言，加载后回一声 `hello` |
| `embed.js` + `embed.css` | `manifest.module.json`（`format: "module"`） | 同页挂载。默认导出 `{ pinId, version, mount }`，`mount(slot, props)` 返回带 `update(props)` 的卸载函数 |

默认 pin 是 `mock-v1`；`mock-v2` 是同一份构建的别名（只改写 manifest 里的 `pinId`，用来演示「官方界面与运行时不是同一个 pin」）。两个 manifest 的形状写在不参与构建的 `manifests.mjs` 里，`src/features/agent-runtime/opencode/stand-in-manifest.test.ts` 会把它们喂给外壳的解析器，保证两边对得上。

## 什么时候构建

不用手工构建。mock 模式的 dev 服务器（`vite.mock.ts`）第一次收到 `/opencode-app/<pin>/...` 请求时调用 `ensureStandIn(pin)`，按源码内容哈希判断要不要重建，构建完把目录整体换掉。改了 `mock-app/src/` 下的文件后刷新页面就是新版本。要手工重建用 `npm --prefix apps/web run build:mock-app`。

## 目录

```
mock-app/
  build.mjs          两次 Vite 构建（JS API）+ 写 manifest；也可当命令行工具跑
  manifests.mjs      两个 manifest 的内容
  tsconfig.json      独立的 TS 配置，由 apps/web/tsconfig.json 引用，tsc -b 会一并检查
  src/
    app.tsx          StandInApp：头部、时间线、输入框、审批弹窗、连接状态门、命令面板
    client.ts        OpenCode HTTP / SSE 客户端（健康检查、消息、发送、中断、审批回复、事件流）
    bridge.ts        和外壳之间的 postMessage 消息（与 src/features/agent-runtime/opencode/bridge.ts 保持一致）
    contract.ts      挂载约定的类型（与 open-code-slot 那边一致）
    runtime.ts       文案（中 / 英）、主题、简易行内格式
    styles.css       Tailwind 4 入口；故意写成上游那种「假设自己拥有整页」的样子
    page/            iframe 入口（index.html + main.tsx）
    embed/           模块入口（main.tsx）
    assets/          logo.svg
```

## 它真的会调 Gateway

仿真界面不是放静态画面，它调的是 mock Gateway 的 OpenCode 接口子集：`GET /global/health`、`GET /session/:id/message`、`POST /session/:id/prompt`、`POST /session/:id/abort`、`POST /permission/:id/reply`，并通过 `GET /global/event`（SSE）接收 `message.part.updated`、`permission.asked`、`session.idle` 等事件。一轮对话的脚本（思考 → 工具调用请求授权 → 执行 → 流式回复）在 `src/api/mock/opencode-gateway.ts` 里。

客户端（`src/client.ts`）会把每个响应的内容读到结尾，这一条不是可有可无的：外壳在 iframe 方式下靠浏览器的请求记录判断网关是否恢复，而 Chromium 只记录内容被读过的请求。真实的官方界面构建物同样要做到这一点，已写进 `apps/web/README.md` 对官方 App 的要求。

外壳传进来的 `productSessionId` 会作为 `x-innoscale-session` 请求头跟着每一个请求发出去，和真实构建物要做的一样（`SESSION_HEADER`，`src/contract.ts`）。mock Gateway 从地址里取会话，不读这个请求头，所以这一条在 mock 模式下看不出来。

**仿真界面说的是 OpenCode 1.x 的接口**（`/global/health`、`/global/event`、`parts`、`/abort`），2.1.4 里已经换成 `/api/...` 和另一套事件。它只配 mock Gateway 用，接不到真实的 Gateway 上。

## 检查

这个目录不在 `apps/web` 的 ESLint 和 Vitest 范围里，由 `tsc -b` 负责类型检查（`tsconfig.json` 被 `apps/web/tsconfig.json` 引用）。构建失败会直接出现在 dev 服务器的响应里（`/opencode-app/<pin>/manifest.json` 返回 500 和错误堆栈）。
