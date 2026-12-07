# @innoscale/api

InnoScale 的控制面：Agent 会话运行在 OpenCode 2.1.4 上时，由这里提供模型中转、会话绑定和 Gateway。独立进程，不依赖 Next.js，复用仓库 `src/lib` 里不依赖 Next 的模块。

OpenCode 的事件不做翻译：需求文档要求原样转发。曾经存在的翻译桥接已删除，原因见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。

## 结构

| 目录 | 作用 |
|------|------|
| `src/relay/` | OpenAI 兼容的模型中转 `/relay/v1/chat/completions`：模型主密钥只在这里 |
| `src/auth.ts` | 从 cookie 解析调用者：校验 `INNOSCALE_session_sig`，再查会话 |
| `src/binding/` | 前端用的会话运行时接口：`GET /api/agent-runtime/config`、`GET|POST /api/workspaces/:workspaceId/agent-sessions/:sessionId/runtime`（`continue` 时由控制面建好第一个运行时会话，`runtime-routes.ts`）；底层的绑定接口 `/api/agent-runtime/sessions`（`plugin.ts`，`resolveAccess` / `ensureBinding` 两边共用） |
| `src/gateway/` | Gateway `/api/opencode/*`（`plugin.ts`）：鉴权、路由策略（`policy.ts`）、固定目录、记录运行时会话 id，然后原样转发；`upstream.ts` 是控制面与运行时之间的请求函数，Gateway 和「建第一个运行时会话」共用 |
| `src/contract.ts` | 浏览器与 Gateway 之间的约定：路径、识别产品会话的请求头、官方 App 构建物的根路径 |
| `src/runtime-sessions.ts` | 映射表 `agent_runtime_sessions` 的读写 |
| `src/deps.ts` | 生产环境的依赖装配（MySQL、Agent History、工作区规则），以及可选的资格检查（Billing、并发上限） |
| `src/smoke/` | 冒烟用的控制面入口：内存版的用户、工作区和绑定，由 `scripts/opencode-smoke.sh` 构建到 `dist-smoke`；不进镜像。`pages.ts` 另外答前端工作区页面要的几个接口（`browser` 模式用），`probe-app/` 是顶替官方 App 的探针页面（按 2.1.4 的协议说话，没有构建步骤） |
| `src/testing/` | 内存版依赖、假 OpenCode 和前后端共用的响应样例 `fixtures/agent-runtime.json`（`apps/web` 的测试也读它），测试用；不进镜像 |

`AGENT_RUNTIME=opencode` 时 `index.ts` 才装配依赖并注册会话运行时接口、绑定接口和 Gateway；`legacy` 下只有 `/health` 和模型中转，不连数据库。

Next 侧：`src/lib/agent-runtime.ts`（开关 `AGENT_RUNTIME`）。开关为 `opencode` 时，旧的 `POST /api/agent` 返回 501。

## 命令

根目录 `npm run dev` 会同时起本包和 `apps/web`；`npm run dev:api` 只起控制面。在本目录：

```bash
npm ci
npm run typecheck
npm test
npm run build               # tsup → dist/
npm run build:smoke         # 冒烟入口 → dist-smoke/（scripts/opencode-smoke.sh 会自己调用）
npm start                   # node dist/index.js
npm run dev                 # tsx watch，开发用
```

## 环境变量

| 变量 | 必需 | 说明 |
|------|------|------|
| `DATABASE_URL` | 是 | 与应用相同的 MySQL 连接串 |
| `AGENT_RUNTIME` | 否 | `legacy`（默认）或 `opencode` |
| `OPENCODE_BASE_URL` | 否 | 默认 `http://opencode:4096` |
| `OPENCODE_PASSWORD` | opencode 时 | sidecar 的 Basic 密码（用户名固定 `opencode`） |
| `RELAY_KEY` | opencode 时 | sidecar 访问中转时出示的密钥 |
| `DEEPSEEK_API_KEY` / `DEEPSEEK_BASE_URL` | opencode 时 | 中转的上游，沿用应用已有的变量名；留空等于未设置，默认打 TokenHub |
| `RELAY_MODEL_MAP` | 否 | 转发前改写模型名，格式 `原名=上游名,原名=上游名`。中转打 DeepSeek 官方接口时写 `deepseek-v4.1-flash=deepseek-flash` |
| `OPENCODE_SANDBOX_ID` / `OPENCODE_RUNTIME_PIN` | 否 | 写进映射表，默认 `static-sidecar` / `2.1.4` |
| `OPENCODE_FORCE_DENY` | 否 | 逗号分隔的工具动作名，Gateway 把它们追加为每个 OpenCode 会话的拒绝规则，控制面自己建的第一个会话也带；默认不拒绝任何动作 |
| `PORT` / `HOST` / `LOG_LEVEL` | 否 | 默认 `8787` / `0.0.0.0` / `info` |

接口事实、启用步骤和已知限制见 `docs/开发说明.md` 的「Agent 运行时：OpenCode」一节。
