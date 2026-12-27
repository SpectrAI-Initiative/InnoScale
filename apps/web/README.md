# InnoScale Web

[文档导航](../../docs/README.md) · [系统架构](../../docs/architecture/架构.md) · [本地产品栈](../../docs/ops/开发说明.md#从零开始本地开发)

`apps/web` 是 Vite + React 单页应用。Node.js 24+，使用 npm。以下命令从仓库根目录运行，Web 使用自己的 TypeScript、ESLint 和 Vitest 配置。

## 从工作区追踪对话

1. [路由](src/app/app.tsx)处理首页、登录、注册、工作区和管理页。[工作区](src/components/shell/workspace-screen.tsx)负责选择产品会话。侧栏通过产品 API 读取 COS 历史。
2. [OpenCodeRuntime](src/features/agent-runtime/open-code-runtime.tsx) 调用 [useAgentRuntime](src/features/agent-runtime/use-agent-runtime.ts) 查询绑定。默认 `USE_NATIVE_CHAT=true`，由 [ColdHistoryView 和 OpencodeChat](src/features/agent-runtime/opencode-chat/opencode-chat.tsx) 分别处理历史和在线对话。
3. [主机总览](src/features/agent-runtime/host-overview.tsx)提供账号级状态。遇到 402、429 或主机已回收时，按[主机交互](../../docs/architecture/主机交互架构.md)与[计费规则](../../docs/architecture/计费.md)处理。
4. `useNativeChat=false` 时启用[官方 App 挂载契约](#官方-app-挂载契约)。业务代码不得直接导入 `resource/opencode`、`mock-app/`、`src/api/mock/` 或 `vite.mock.ts`。

配置与运行时接口见[打开与继续](../../docs/architecture/架构.md#31-打开与继续)。修改返回结构时同步检查[共享样例](../api/src/testing/fixtures/agent-runtime.json)和前端测试。按产品会话隔离草稿和缓存，浏览器只访问同源 Gateway。

## 怎么跑

根目录 `npm run dev` 会同时起本包和 `apps/api`。下面的命令只起前端。

```bash
npm --prefix apps/web ci

# 1) 不需要任何后端：mock 模式
VITE_API_MOCK=1 npm --prefix apps/web run dev        # http://127.0.0.1:5173

# 2) 连控制面（apps/api，默认 8787）
npm --prefix apps/web run dev

# 3) 经本机 gateway（与线上同形：/api → api）
WEB_API_PROXY_TARGET=http://127.0.0.1:3000 npm --prefix apps/web run dev
```

PowerShell 写环境变量：`$env:VITE_API_MOCK = "1"; npm --prefix apps/web run dev`。

验证真实登录用本地 Nginx 网关，回调地址须匹配 Keycloak 的客户端配置。`npm run dev` 供宿主机联调使用。

## 校验

```bash
npm --prefix apps/web run typecheck
npm --prefix apps/web run lint
npm --prefix apps/web test
npm --prefix apps/web run build
```

## 开关与环境变量

前端读的都是 `VITE_*`（编译进包）。服务端专用的两个变量没有 `VITE_` 前缀，只在 `vite.config.ts` 里用。

| 变量 | 默认 | 说明 |
|------|------|------|
| `VITE_AGENT_RUNTIME` | `opencode` | `AGENT_RUNTIME` 的构建期兜底，仅支持 `opencode`。控制面的 `/api/agent-runtime/config` 存在时以它为准 |
| `VITE_API_MOCK` | 关 | `1` 时启用本地 mock。生产构建里设置它会直接报错 |
| `VITE_MOCK_RUNTIME_SCENARIO` | `ok` | mock 的默认场景，见下表 |
| `VITE_MOCK_APP_FORMAT` | `iframe` | 仿真界面用哪种构建挂进页面：`iframe`（整页，放进同源 iframe）或 `module`（同页挂载）。地址里加 `?app=module` 可临时切换 |
| `VITE_OPENCODE_GATEWAY_URL` | `/api/opencode` | Agent Gateway，必须同源 |
| `VITE_OPENCODE_APP_BASE_URL` | `/opencode-app` | 官方 App 构建物的根路径，必须同源 |
| `VITE_SUPPORT_EMAIL`、`VITE_APP_VERSION` | — | 设置页显示的联系邮箱和版本号 |
| `WEB_API_PROXY_TARGET` | `http://127.0.0.1:8787` | 开发服务器把 `/api` 代理到哪里 |
| `WEB_AUTH_PROXY_TARGET` | 不代理 | 设置后把 `/auth` 代理到 Keycloak |

## 本地 mock

开发服务器模拟登录、会话索引、运行时与 Gateway。访问 `http://127.0.0.1:5173/workspace/ws_demo?mock=quota` 更换场景。场景状态由标签页共享，更换场景会重置计时器。可用场景见[定义](src/api/mock/scenarios.ts)。

| 目的 | `mock` 参数 |
|---|---|
| 就绪、冷启动、回收 | `ok`、`cold`、`sandbox-recycled` |
| 额度或并发不足 | `billing`、`billing-midway`、`quota` |
| 登录失效、越权、网络异常 | `session-expiry`、`forbidden`、`gateway-down` |
| 接口错误、缺失 | `failed`、`unavailable` |
| 官方 App 构建缺失或版本不匹配 | `app-missing`、`pin-mismatch` |

[仿真 App](mock-app/README.md) 仅用于挂载路径，`?app=iframe` 或 `?app=module` 选择其格式，不会切换默认对话组件。真实渲染、沙箱隔离和恢复需在[产品验收](../../docs/acceptance/对话生命周期验收.md)中另测。

## 官方 App 挂载契约

[构建与发布](../../docs/ops/开发说明.md#官方-app-构建与发布)完成后，[加载器](src/features/agent-runtime/opencode/load-opencode-app.ts) 读取 `/opencode-app/<pinId>/manifest.json`。目录、manifest、模块或 iframe 声明的 pin 必须与运行时一致。模块示例为

```json
{
  "pinId": "2.4.3",
  "version": "2.4.3",
  "entry": { "format": "module", "url": "app.js" },
  "css": ["app.css"]
}
```

- **共用约定**。`sessionId` 是 OpenCode 会话 ID，`productSessionId` 是 `x-innoscale-session` 的值。`server.url` 为同源 Gateway 的绝对地址。每次请求带产品会话头，401 交给外壳处理。不要向浏览器提供沙箱口令。
- **模块**。默认导出 `{ pinId, mount(slot, props) }`。只向 `#opencode-slot` 挂载，返回卸载函数，可选 `update(props)` 同步主题和语言。资源使用相对路径，避免全局样式、弹窗和快捷键影响工作区。发请求时再读取 `globalThis.fetch`，使 Gateway 监听生效。
- **iframe**。`entry.format` 设为 `iframe`，URL 可使用 `{sessionId}`、`{productSessionId}`、`{server}`、`{theme}`、`{locale}` 占位符。嵌入页与宿主同源，使用[消息桥](src/features/agent-runtime/opencode/bridge.ts)确认 pin 和同步主题、语言。保持资源、导航和 Service Worker 作用域在子目录内。
- **断线恢复**。请求响应体要读完或显式取消。iframe 的网络观测依赖已完成请求的资源计时记录。不能只看长连接来判断恢复，还要观察[网关监控](src/features/agent-runtime/gateway-watch.ts)与运行时复查结果。
